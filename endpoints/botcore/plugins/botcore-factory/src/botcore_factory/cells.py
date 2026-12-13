"""Cells: registering one claims its issues on GitHub and assigns it a plan.

Registration is reserve, then start: the foreman calls ``cell-register`` before
``delegate_task``, so a refusal costs nothing, then ``cell-attach`` with the thread. Every limit
is checked before anything is written, under the state lock, so two registrations cannot both
take the last seat or issue. ``lane-drop`` releases the claims and forgets the cell;
``gate-allow`` records a diagnosis that lets a repair edit a gate.
"""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path, PurePath
from typing import Any, cast

import botcore_factory.scope_hold as scope_hold
from botcore_factory import cell_env, cell_instances, change_report, dials, plan_quota, records
from botcore_factory.claims import (
    Claim,
    claim_body,
    format_time,
    live_claim_beside,
    park_body,
    park_comment_body,
    parse_park_question,
    parse_time,
    release_body,
)
from botcore_factory.events import answer, emit
from botcore_factory.intake import Backlog, not_dispatchable_reasons, read_backlog
from botcore_factory.labels import (
    ACCEPTED,
    IN_PROGRESS,
    NEEDS_DECISION,
    NOT_PLANNABLE,
    PARKED,
    PLANNED,
    TRIAGE,
)
from botcore_factory.lane_base import MERGE_QUEUED, counted_ejections
from botcore_factory.lock import HostLock
from botcore_factory.runtime import EXTERNAL, RETRY, STOP, Factory, Refusal, call, fix_input
from botcore_factory.world import GatewayError, GatewayUnavailable, Plan, WorldError

#: Cell states that hold a seat; a parked cell (waiting on the owner) frees its seat, and so
#: does an ejected one that waits on the owner toward ``cells.max`` (``holding_seats``).
SEATED_STATES = frozenset(
    {"registered", "working", "queued", "held", "validating", "ready", "ejected", scope_hold.HELD}
)


@dataclass(frozen=True)
class PlanChoice:
    plan: Plan | None
    next_reset: str | None
    ceiling: float
    now: datetime | None = None


#: Days in a plan's window, for a plan that names no reset (the share elapsed says how far in).
WINDOW_DAYS = 7.0
#: The least time to a reset a pace is computed over, so a window about to reset (or a cache
#: whose reset has passed) has a large pace rather than an infinite one.
MIN_DAYS = 1 / 24


def days_to_reset(plan: Plan, now: datetime) -> float:
    """Days until the plan's window resets: from ``resetsAt``, else from the share elapsed."""
    if plan.resets_at:
        days = (parse_time(plan.resets_at) - now).total_seconds() / 86400
    else:
        days = WINDOW_DAYS * (100 - plan.elapsed) / 100
    return max(MIN_DAYS, days)


def pace(plan: Plan, ceiling: float, now: datetime) -> float:
    """How much of the plan's remaining room must be spent a day to use it by its reset: the room
    below ``plans.ceiling`` (percent of the window) over the days until the reset.

    The plan with the highest pace is the one whose allowance most needs spending before it resets
    (the owner's rule): 10% left with four days to go (2.5 a day) loses to 100% left with five
    (20 a day), so every plan tracks to its ceiling around its own reset.
    """
    return max(0.0, ceiling - plan.used) / days_to_reset(plan, now)


def reconcile_shared_plans(plans: list[Plan]) -> list[Plan]:
    """Reconcile ordinary and restricted instances sharing one plan as one allowance (#4012)."""
    return plan_quota.reconcile_shared_plans(plans, provider_family)


def choose_plan(plans: list[Plan], ceiling: float, now: datetime) -> PlanChoice:
    """The plan with the highest pace (room below the ceiling per day to its reset) below the
    ceiling.

    A plan at or above ``plans.ceiling``, or a stale one, is skipped. Shared plans (ordinary and
    restricted instances linked by ``plan_group``) are reconciled into one allowance first. With
    none left, ``next_reset`` says when the first window resets.
    """
    reconciled = reconcile_shared_plans(plans)
    live = [plan for plan in reconciled if plan.stale is None]
    open_plans = [plan for plan in live if plan.used < ceiling]
    if open_plans:
        best = max(open_plans, key=lambda plan: (pace(plan, ceiling, now), -plan.used, plan.id))
        return PlanChoice(best, None, ceiling, now)
    resets = sorted(plan.resets_at for plan in live if plan.resets_at)
    return PlanChoice(None, resets[0] if resets else None, ceiling, now)


def describe_plan(plan: Plan, ceiling: float, now: datetime) -> dict[str, Any]:
    described = {
        "id": plan.id,
        "provider": plan.provider,
        "used": plan.used,
        "elapsed": plan.elapsed,
        "room": plan.room,
        # The room pace spends: percent of the window left below plans.ceiling.
        "left": round(max(0.0, ceiling - plan.used), 2),
        # Percent of the window to spend a day to reach the ceiling at the reset; highest first.
        "pace": round(pace(plan, ceiling, now), 2),
        "daysToReset": round(days_to_reset(plan, now), 2),
        "aboveCeiling": plan.used >= ceiling,
        "resetsAt": plan.resets_at,
    }
    if plan.stale is not None:
        described["stale"] = plan.stale
    return described


def stale_plans(plans: list[Plan]) -> list[dict[str, str]]:
    """The plans whose cache is out of date, so the owner sees them rather than a silent gap."""
    return [{"id": plan.id, "reason": plan.stale} for plan in plans if plan.stale is not None]


def read_plans(factory: Factory) -> list[Plan]:
    try:
        plans = factory.world.plans.read()
        if not plans:
            raise WorldError("no weekly plan windows")
        return reconcile_shared_plans(plans)
    except WorldError as exc:
        raise Refusal(
            "PLANS_UNREADABLE",
            f"Cannot read the plans' weekly windows: {exc}",
            "Open T3 Code so it refreshes its usage caches, then retry",
            recovery=EXTERNAL,
        ) from exc


#: How a refusal names each provider family.
FAMILY_NAMES = {"claude": "Claude", "antigravity": "Antigravity", "codex": "Codex"}


def provider_family(provider: str) -> str | None:
    """The family a plan's provider belongs to (``claudeAgent_2`` is Claude), or None."""
    for name in (provider, provider.rsplit("_", 1)[0]):
        for family, members in dials.PROVIDER_FAMILIES.items():
            if name in members:
                return family
    return None


def cell_families(overrides: dict[str, Any]) -> list[str]:
    """The provider families whose plans a cell may start on, from ``cells.providers``; a
    hand-edited state that names none reads as the default."""
    families = dials.provider_list(dials.value(overrides, "cells.providers"))
    return families or dials.provider_list(dials.DEFAULT_CELL_PROVIDERS)


def cell_plans(plans: list[Plan], overrides: dict[str, Any]) -> list[Plan]:
    """The plans a cell may start on: those whose provider ``cells.providers`` admits. By
    default that is Claude's and Antigravity's, never Codex's, as model routing says."""
    allowed = set(cell_families(overrides))
    return [plan for plan in plans if provider_family(plan.provider) in allowed]


def _families_named(overrides: dict[str, Any]) -> str:
    names = [FAMILY_NAMES.get(family, family) for family in cell_families(overrides)]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " or " + names[-1]


def no_plan_reason(
    plans: list[Plan], choice: PlanChoice, overrides: dict[str, Any]
) -> tuple[str, str, str]:
    """Why no plan was chosen, as a refusal code, message and suggestion: no plan from a
    provider cells may use, or every plan a cell may take stale or at its ceiling."""
    which = f"{_families_named(overrides)} plan"
    if not plans:
        return (
            "NO_CELL_PLAN",
            f"No {which} is signed in on this host with a weekly window, and cells.providers "
            f"({dials.value(overrides, 'cells.providers')}) keeps cells on those providers",
            "Ask the owner to sign in on the lane host's T3 Code to a provider cells.providers "
            "admits (a provider whose usage cache lists no weekly window has no plan yet); "
            "admitting another provider is the owner's call, since model routing keeps Codex "
            "plans off cells",
        )
    if all(plan.stale is not None for plan in plans):
        return (
            "PLANS_STALE",
            f"Every {which}'s usage cache is out of date: "
            + "; ".join(f"{plan.id}: {plan.stale}" for plan in plans),
            "Open T3 Code on the lane host so it refreshes its usage caches, and delete the cache "
            "of any provider instance that was removed; lane-status lists stalePlans",
        )
    stale = sum(1 for plan in plans if plan.stale is not None)
    return (
        "PLAN_ABOVE_CEILING",
        f"Every {which} is at or above plans.ceiling ({_percent(choice.ceiling)})"
        + (f", or stale ({stale}: see stalePlans)" if stale else ""),
        f"Start nothing until the next window resets at "
        f"{choice.next_reset or 'an unknown time'}; lane-status says when canStartCell returns",
    )


def waits_on_owner(cell: dict[str, Any], overrides: dict[str, Any]) -> bool:
    """An ejected fleet cell whose own failures reached ``cells.maxEjections``: its foreman stops
    and the owner decides (an ``ejection-excuse``, a re-enqueue or a drop), so it frees its
    seat until then (lushly-dev/afd#1593). Interactive session hand-offs are unseated and never
    count as waiting on the owner's fleet ceiling."""
    if cell.get("session") or scope_hold.protected(cell):
        return False
    return cell.get("state") == "ejected" and counted_ejections(cell) >= dials.value(
        overrides, "cells.maxEjections"
    )


def seated(state: dict[str, Any]) -> list[dict[str, Any]]:
    """The fleet cells still active: not parked and not interactive session hand-offs.
    The lane is idle, and its host free to move, only with none (and empty queue/held)."""
    return [
        cell
        for cell in state["cells"]
        if scope_hold.protected(cell)
        or (not cell.get("session") and cell.get("state", "working") in SEATED_STATES)
    ] + scope_hold.orphaned(state)


def holding_seats(state: dict[str, Any]) -> list[dict[str, Any]]:
    """The cells that count toward ``cells.max``: the active ones, less those that wait on the
    owner or have finalized recovery and write protection for completed work."""
    return [
        cell
        for cell in seated(state)
        if not waits_on_owner(cell, state["dials"]) and not scope_hold.released(state, cell)
    ]


#: Where the lane's slots keep their build output; empty keeps it beside the slots.
BUILD_DIR_DIAL = "host.buildDir"


@dataclass(frozen=True)
class DiskShort:
    """Free disk below ``host.minFreeDiskGb`` where cells and the lane's slots build."""

    free: float
    floor: float
    where: str
    machine: str

    @property
    def message(self) -> str:
        return (
            f"{self.free:g} GB of disk is free on {self.machine} at {self.where}; "
            f"host.minFreeDiskGb is {self.floor:g}"
        )

    @property
    def suggestion(self) -> str:
        return (
            f"Free disk on that volume: {self.where} holds the lane's slots or their build "
            "output (Rust target directories reach tens of GB: `du -sh` them; a slot's is "
            "removed when it takes another branch), point host.buildDir at a data volume, or "
            "lower host.minFreeDiskGb with dial-set if the host can spare it"
        )


def build_root(factory: Factory, overrides: dict[str, Any]) -> str:
    """Where the lane's slots keep their build output (lushly-dev/afd#1641): under
    ``host.buildDir`` when set (a data volume), in ``<slots' folder name>-build``, else
    ``.build`` in the slots' directory. Never the slots' directory itself: with the repository
    on that volume, ``<host.buildDir>/<slots' folder name>`` is where its slots are checked out.
    A ``host.buildDir`` that is not a directory raises WorldError: an unmounted volume's mount
    point would put the build on the system disk."""
    slots = factory.world.git.slots_dir()
    chosen = dials.value(overrides, BUILD_DIR_DIAL)
    if chosen:
        if not factory.world.machine.is_dir(chosen):
            raise WorldError(
                f"host.buildDir {chosen} is not a directory on {factory.world.machine.id()}: "
                "mount its volume or create it, or set host.buildDir to an empty string with "
                "dial-set, then lane-resume"
            )
        return str(PurePath(chosen) / f"{PurePath(slots).name}-build")
    return str(PurePath(slots) / ".build")


def build_dir(factory: Factory, overrides: dict[str, Any], slot: str) -> str:
    """The slot's own build directory, which its jobs get as ``CARGO_TARGET_DIR``."""
    return str(PurePath(build_root(factory, overrides)) / slot)


def disk_short(factory: Factory, overrides: dict[str, Any]) -> DiskShort | None:
    """Whether free disk where the lane's slots build is below ``host.minFreeDiskGb``: a full
    disk ejected a good branch mid-build (lushly-dev/afd#1565), so it refuses work instead.
    Both the slots' directory and, when ``host.buildDir`` names another, the build output's are
    read; the shorter is reported. A floor of 0 reads nothing; a failed read refuses
    ``DISK_UNREADABLE``."""
    floor = dials.value(overrides, "host.minFreeDiskGb")
    if floor <= 0:
        return None
    world = factory.world
    try:
        places = [world.git.slots_dir()]
        if dials.value(overrides, BUILD_DIR_DIAL):
            places.append(build_root(factory, overrides))
        free, where = min((world.machine.free_disk_gb(place), place) for place in places)
    except WorldError as exc:
        raise Refusal(
            "DISK_UNREADABLE",
            f"Cannot read free disk where the lane's slots build: {exc}",
            "Fix what the message names (the lane's slots go beside the checkout, so a checkout "
            "at a filesystem root or inside a submodule has none; host.buildDir must be on a "
            "mounted volume), or set host.minFreeDiskGb to 0 with dial-set to skip the check",
            recovery=EXTERNAL,
        ) from exc
    if free >= floor:
        return None
    return DiskShort(round(free, 1), floor, where, world.machine.id())


def _validate(issues: list[int], branch: str, route: str) -> None:
    problems = []
    if not issues:
        problems.append("issues is empty")
    if any(not isinstance(n, int) or isinstance(n, bool) or n < 1 for n in issues):
        problems.append("issues must be issue numbers")
    if len(set(issues)) != len(issues):
        problems.append("issues lists an issue twice")
    if not branch.strip() or any(c.isspace() for c in branch) or branch.startswith("-"):
        problems.append("branch must be a branch name")
    if not route.strip():
        problems.append("route must name a model route, e.g. opus/medium")
    if problems:
        raise Refusal(
            "VALIDATION_ERROR",
            "; ".join(problems),
            "Pass issues (one issue number by default), the cell's branch and its route",
            recovery=fix_input("issues", "branch", "route"),
        )


def _check_issue_count(
    issues: list[int], overrides: dict[str, Any], related_because: str | None
) -> None:
    most = dials.value(overrides, "cells.issuesMax")
    if len(issues) > most:
        raise Refusal(
            "TOO_MANY_ISSUES",
            f"{len(issues)} issues for one cell; cells.issuesMax is {most}",
            "Register one cell per issue, or raise cells.issuesMax with dial-set for a package "
            "of issues that share files and pass related_because",
            recovery=fix_input("issues"),
        )
    if len(issues) > 1 and not (related_because or "").strip():
        raise Refusal(
            "TOO_MANY_ISSUES",
            f"Issues {', '.join(f'#{n}' for n in issues)} share a cell without a reason",
            "Pass related_because, saying what the issues share (the files or the change), or "
            "register one cell per issue",
            recovery=fix_input("related_because"),
        )


def _check_issues(
    factory: Factory,
    issues: list[int],
    *,
    branch: str | None = None,
    machine: str | None = None,
) -> Backlog:
    backlog = read_backlog(factory, issues, from_base=True)
    by_number = {issue.number: issue for issue in backlog.issues}
    for number in issues:
        issue = by_number[number]
        own_partial = False
        if number in backlog.claims:
            claim = backlog.claims[number]
            if (
                claim is not None
                and branch is not None
                and machine is not None
                and claim.branch == branch
                and claim.machine == machine
                and not claim.expired(backlog.now)
            ):
                # Resuming our own interrupted/partial claim (the gateway allows retrying
                # issue-claim as the same holder after an upstream outage).
                own_partial = True
            elif (claim is None or claim.expired(backlog.now)) and backlog.only_own_pr(
                number, branch
            ):
                # A stranded fleet branch (lushly-dev/afd#4003): its claim is missing or
                # lapsed and its own PR is the only one open, so its cell takes it back.
                own_partial = True
            else:
                holder = (
                    f"{claim.branch} ({claim.machine}, lease until {claim.lease_until}"
                    f"{', expired' if claim.expired(backlog.now) else ''})"
                    if claim
                    else "an unknown holder (status:in-progress without a claim comment)"
                )
                raise Refusal(
                    "ALREADY_CLAIMED",
                    f"Issue #{number} is claimed by {holder}",
                    "Take another issue from issue-check's dispatchable list; an expired or "
                    "unrecorded claim shows in issue-check's staleClaims to release",
                    recovery=call("issue-check"),
                    holder=claim.describe() if claim else None,
                )
        reasons = not_dispatchable_reasons(
            backlog, issue, allow_own_claim=own_partial, branch=branch
        )
        if reasons:
            outside = any(ACCEPTED in reason for reason in reasons)
            trust = backlog.trust
            raise Refusal(
                "NOT_DISPATCHABLE",
                f"Issue #{number} cannot be taken: {'; '.join(reasons)}"
                + (
                    f" (judged by the trusted-author list on {trust.source})"
                    if outside and trust is not None and trust.source
                    else ""
                ),
                "Leave it to the owner: only the owner adds intake:accepted, after reading the "
                "issue as it now stands. Defer it with needs:decision, assigned to the owner, and "
                "take another issue from issue-check's dispatchable list"
                if outside
                else "Run triage-issues to plan it (one execution profile, no open owner "
                "question), or take an issue from issue-check's dispatchable list",
                recovery=call("issue-check"),
                reasons=reasons,
                **(
                    {"trustedAuthors": trust.details()}
                    if outside and trust is not None and trust.details()
                    else {}
                ),
            )
    return backlog


def _check_capacity(
    factory: Factory, state: dict[str, Any], *, plan_id: str | None = None
) -> PlanChoice:
    overrides = state["dials"]
    most = dials.value(overrides, "cells.max")
    if len(holding_seats(state)) >= most:
        raise Refusal(
            "CELLS_FULL",
            f"{len(holding_seats(state))} cells hold seats; cells.max is {most}",
            "Start the cell when a seat frees: lane-wait reports merged and queue-room events, "
            "and lane-status says canStartCell",
            recovery=call("lane-status"),
        )
    plans = cell_plans(read_plans(factory), overrides)
    if plan_id is not None:
        plans = [plan for plan in reconcile_shared_plans(plans) if plan.id == plan_id]
    choice = choose_plan(plans, dials.value(overrides, "plans.ceiling"), factory.world.clock.now())
    if choice.plan is None:
        code, message, suggestion = no_plan_reason(plans, choice, overrides)
        raise Refusal(
            code,
            message,
            suggestion,
            recovery=EXTERNAL,
            nextReset=choice.next_reset,
        )
    floor = dials.value(overrides, "host.minFreeGb")
    free = factory.world.machine.free_memory_gb()
    if free < floor:
        raise Refusal(
            "HOST_LOADED",
            f"{free:g} GB of memory is free on {factory.world.machine.id()}; host.minFreeGb is "
            f"{floor:g}",
            "Wait for running work to finish (lane-wait), or lower host.minFreeGb with dial-set "
            "if the host can spare it",
            recovery=EXTERNAL,
        )
    short = disk_short(factory, overrides)
    if short is not None:
        raise Refusal(
            "DISK_LOW", short.message, short.suggestion, recovery=EXTERNAL, freeDiskGb=short.free
        )
    return choice


def register(  # noqa: PLR0913 - optional dedicated instance binding parameters (#4012)
    factory: Factory,
    issues: list[int],
    branch: str,
    route: str,
    thread: str | None,
    related_because: str | None = None,
    guard: Callable[[dict[str, Any]], None] | None = None,
    provider_instance: str | None = None,
    config_revision: str | None = None,
) -> dict[str, Any]:
    """Claim ``issues`` for a new cell on ``branch`` and record it; the cell is returned.

    More than one issue is a package the foreman names: ``related_because`` says why they share
    a cell, and ``cells.issuesMax`` caps the count. ``guard`` (the foreman's session check) runs
    first inside the transaction. When ``provider_instance`` is supplied, refuses ordinary/built-in
    instances and records the bound dedicated instance (and optional ``config_revision``) for
    verification at ``cell-attach`` (#4012).
    """
    _validate(issues, branch, route)
    if provider_instance is not None and cell_instances.is_ordinary_instance(provider_instance):
        raise Refusal(
            "ORDINARY_INSTANCE_REFUSED",
            f"Instance {provider_instance!r} is an ordinary/built-in instance and cannot run a "
            "restricted cell",
            "Register the cell with its dedicated restricted provider_instance",
            recovery=STOP,
        )
    with factory.store.update(f"cell-register {branch}") as state:
        if guard is not None:
            guard(state)
        _check_issue_count(issues, state["dials"], related_because)
        if any(cell["branch"] == branch for cell in state["cells"]):
            raise Refusal(
                "ALREADY_EXISTS",
                f"A cell is already registered for {branch}",
                f"Register under another branch name, or lane-drop {branch} first",
                recovery=fix_input("branch"),
            )
        scope_hold.check_target(state, thread, None, issues, branch=branch)
        # The host's limits first: a loaded host refuses before anything is read from GitHub.
        choice = _check_capacity(factory, state)
        if choice.plan is None:
            raise RuntimeError("capacity check returned without a selected plan")
        world = factory.world
        alias = world.machine.alias()
        backlog = _check_issues(factory, issues, branch=branch, machine=alias)
        now = world.clock.now()
        hours = dials.value(state["dials"], "claims.leaseHours")
        claim = Claim(branch, alias, format_time(now + timedelta(hours=hours)))
        _claim(factory, issues, claim, lease_hours=hours)
        cell = {
            "branch": branch,
            "issues": list(issues),
            "route": route,
            "thread": thread,
            # every thread that works on the cell, for the fold's Factory-session trailers
            "threads": [thread] if thread and thread.strip() else [],
            "plan": choice.plan.id,
            # The plan's provider family: the cell runs wholly on it (Opus on claude, Neon on
            # antigravity), whatever route the foreman guessed from lane-status beforehand.
            "planProvider": provider_family(choice.plan.provider),
            "state": "registered",
            "ejections": 0,
            "registeredAt": format_time(now),
            "leaseUntil": claim.lease_until,
            # The cell's own record keeps the machine's name; only the public claim uses the alias.
            "machine": world.machine.id(),
            "claimMachine": alias,
            **(
                {"providerInstance": provider_instance.strip()}
                if provider_instance and provider_instance.strip()
                else {}
            ),
            **(
                {"configRevision": config_revision.strip()}
                if config_revision and config_revision.strip()
                else {}
            ),
        }
        package = {"relatedBecause": (related_because or "").strip()} if len(issues) > 1 else {}
        cell.update(package)
        state["cells"].append(cell)
        answer(state, "cell-register", format_time(now))
        tracker = state["lane"].get("planCapacity")
        if isinstance(tracker, dict) and tracker.get("blocked"):
            state["lane"]["planCapacity"] = {"blocked": False, "at": format_time(now)}
        profiles = [
            label.removeprefix("execution:")
            for issue in backlog.issues
            for label in issue.labels
            if label.startswith("execution:")
        ]
        factory.store.append_record(
            records.make(
                "cell-registered",
                format_time(now),
                state["lane"].get("runId"),
                branch=branch,
                issues=list(issues),
                plan=choice.plan.id,
                route=route,
                profile=profiles[0] if profiles else "unknown",
                **package,
            )
        )
    return cell


def threads(cell: dict[str, Any] | None) -> list[str]:
    """Every T3 Code thread that has worked on a cell, first to last: the lane names each in
    the commit it folds the branch into (``Factory-session:``, lushly-dev/afd#1887). None for a
    cell registered before the list was kept, whose earlier threads are not known: naming only
    its latest could make another thread's change read as a miss."""
    found = cell.get("threads") if cell else None
    out: list[str] = []
    for thread in found if isinstance(found, list) else []:
        if isinstance(thread, str) and thread.strip() and thread not in out:
            out.append(thread)
    return out


def find(state: dict[str, Any], branch: str) -> dict[str, Any]:
    cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
    if cell is None:
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "lane-status lists the cells; register one with cell-register",
            recovery=call("lane-status"),
        )
    scope_hold.require_active(cell)
    return cast("dict[str, Any]", cell)


def attach(
    factory: Factory,
    branch: str,
    thread: str,
    worktree: str | None = None,
    provider_instance: str | None = None,
    config_revision: str | None = None,
) -> dict[str, Any]:
    """Record the T3 Code thread (and optionally its worktree) for a registered cell.

    When ``worktree`` is given, records its resolved path in the cell record and writes
    ``<worktree>/.factory/cell.json`` when the directory exists so cell hooks identify the
    worktree even across branch switches or detached HEADs. When the cell is bound to a dedicated
    restricted ``providerInstance`` (or ``provider_instance`` is supplied), verifies the attached
    instance and ``config_revision`` before activating the cell or issuing a writer token (#4012).
    """
    if not thread.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "thread is empty",
            "Pass the thread delegate_task returned",
            recovery=fix_input("thread"),
        )
    resolved_worktree: str | None = None
    if worktree is not None and worktree.strip():
        resolved_worktree = str(Path(worktree.strip()).resolve())
    issuing = resolved_worktree is not None and Path(resolved_worktree).is_dir()
    with factory.store.update(f"cell-attach {branch}") as state:
        cell = find(state, branch)
        scope_hold.check_attachment(cell)
        scope_hold.check_target(state, thread, resolved_worktree, cell.get("issues"), branch=branch)
        verified_instance, verified_revision = cell_instances.verify_attached_instance(
            cell,
            thread=thread,
            provider_instance=provider_instance,
            config_revision=config_revision,
            inspector=getattr(factory.world, "instance_inspector", None),
        )
        cell["thread"] = thread
        # A cell registered before the list was kept may have had other threads: its history
        # stays unknown, and its fold names nobody rather than only some (lushly-dev/afd#1887).
        if isinstance(cell.get("threads"), list) and thread not in cell["threads"]:
            cell["threads"].append(thread)
        if resolved_worktree is not None:
            cell["worktree"] = resolved_worktree
            if issuing:
                cell_env.write_cell_marker(Path(resolved_worktree), branch)
                cell["writerPending"] = True
        if verified_instance is not None:
            cell["attachedInstance"] = verified_instance
        if verified_revision is not None:
            cell["attachedConfigRevision"] = verified_revision
        if cell.get("state") == "registered":
            cell["state"] = "working"
    if issuing and resolved_worktree is not None:
        writer = _issue_writer(factory, branch, Path(resolved_worktree))
        with factory.store.update(f"cell-attach {branch} writer") as state:
            cell = find(state, branch)
            cell.pop("writerPending", None)
            cell.pop("writer", None)
            cell.pop("writerRefused", None)
            cell.update(writer)
    return cell


def _issue_writer(factory: Factory, branch: str, worktree: Path) -> dict[str, Any]:
    """Issue the cell's writer token and write it to ``<worktree>/.factory/cell.token`` (#4365).

    ``{"writer": id}``, or ``{"writerRefused": why}`` when the gateway issued none (a gateway
    older than ``writer-issue``, a foreman token naming no machine, another caller's claim or
    writer): the cell then writes with the host's ``cell.token`` while one is installed, so the
    attach itself never fails for it. A refusal that says no writer is the cell's removes the
    file, so the cell never presents one that is no longer its own; an outage, or another
    issuer's active writer, leaves it as it was."""
    try:
        issued = factory.world.github.issue_writer(branch)
        token = str(issued.get("token") or "")
        if not token:
            raise WorldError("the gateway's writer-issue answer held no token")
        expires = issued.get("expiresAt")
        cell_env.write_cell_writer(worktree, token, expires if isinstance(expires, str) else None)
    except GatewayError as exc:
        if not isinstance(exc, GatewayUnavailable) and exc.code != "WRITER_ACTIVE":
            cell_env.remove_cell_writer(worktree)
        return {"writerRefused": f"{exc.code}: {exc.error_message}"}
    except (WorldError, OSError, ValueError) as exc:
        cell_env.remove_cell_writer(worktree)
        return {"writerRefused": str(exc)}
    return {"writer": str(issued.get("id") or "")}


def revoke_writers(factory: Factory, branch: str, worktree: str | None = None) -> dict[str, Any]:
    """Revoke the writer tokens bound to ``branch`` once its entry lands, is dropped or its
    cell parks (#4365): ``writersRevoked``, or ``writersNotRevoked`` naming why none could be.
    Best effort: a writer left active lapses on its own, so its revocation never stops the
    step it follows. The cell's own writer file in ``worktree`` goes too, so a parked cell
    resumed before it is attached again writes with the host's token, never a revoked one."""
    if worktree and Path(worktree).is_dir():
        cell_env.remove_cell_writer(Path(worktree))
    try:
        revoked = factory.world.github.revoke_writers(branch)
    except WorldError as exc:
        return {"writersNotRevoked": str(exc)}
    return {"writersRevoked": revoked} if revoked else {}


def gate_allow(
    factory: Factory,
    branch: str,
    reason: str,
    guard: Callable[[dict[str, Any]], None] | None,
    head: str,
) -> dict[str, Any]:
    """Record that a diagnosis found the repair's gate edit to be the right one, for one head.

    Only the live foreman calls it (the factory host), after a diagnosis on the stronger route.
    It covers ``head``, the commit it diagnosed (the cell's ``GATE_EDIT_IN_REPAIR`` names it),
    and no other: never the worktree's head now, which the cell may have moved since, and a later
    commit needs a new diagnosis.
    """
    if not reason.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "reason is empty",
            "Say what the diagnosis found",
            recovery=fix_input("reason"),
        )
    if not head.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "head is empty",
            "Pass the commit you diagnosed, which the cell's GATE_EDIT_IN_REPAIR names",
            recovery=fix_input("head"),
        )
    head = head.strip()
    with factory.store.update(f"gate-allow {branch}") as state:
        if guard is not None:
            guard(state)
        cell = find(state, branch)
        cell["gateAllowed"] = {
            "reason": reason,
            "head": head,
            "at": format_time(factory.world.clock.now()),
        }
    return {"allowed": True, "branch": branch, "head": head}


def measure_approve(factory: Factory, branch: str, reason: str) -> dict[str, Any]:
    """Release a branch held for ``gate-change`` or ``measure-change`` to the queue.

    Only served on the ``factory`` host (never ``factory-cell``); approves the exact held
    head so a later commit on the branch re-triggers the hold. When the queue is full at
    approval time, the entry converts to a ``queue-full`` hold so ``queue_held`` promotes it
    as soon as room opens.
    """
    if not reason.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "reason is empty",
            "Say why the change is approved",
            recovery=fix_input("reason"),
        )
    with factory.store.update(f"measure-approve {branch}") as state:
        held = next(
            (
                entry
                for entry in state["held"]
                if entry.get("branch") == branch
                and entry.get("holdReason") in change_report.OWNER_HOLD_REASONS
            ),
            None,
        )
        if held is None:
            raise Refusal(
                "NOT_FOUND",
                f"{branch} is not held for gate-change or measure-change",
                "lane-status lists held branches and their holdReason",
                recovery=call("lane-status"),
            )
        now = format_time(factory.world.clock.now())
        head = held.get("head", "")
        state["held"].remove(held)
        for key in ("holdReason", "holdReasons", "holdDetail"):
            held.pop(key, None)
        cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
        if cell is not None:
            cell["gateChangeApproved"] = {"head": head, "reason": reason.strip(), "at": now}
        most = dials.value(state["dials"], "lane.queueMax")
        if len(state["queue"]) < most:
            held["state"] = "queued"
            state["queue"].append(held)
            if cell is not None:
                cell["state"] = "queued"
            placed = "queued"
            factory.store.append_record(
                records.make(
                    "queued",
                    now,
                    state["lane"].get("runId"),
                    branch=branch,
                    attempt=held.get("attempt", 1),
                )
            )
        else:
            held["state"] = "held"
            held["holdReason"] = "queue-full"
            state["held"].append(held)
            if cell is not None:
                cell["state"] = "held"
            placed = "held"
        answered = answer(state, "measure-approve", now, branch=branch)
    result = {
        "approved": True,
        "branch": branch,
        "head": head,
        "state": placed,
        "answered": answered,
    }
    if placed == "held":
        result["holdReason"] = "queue-full"
    return result


def ejection_excuse(
    factory: Factory,
    branch: str,
    reason: str,
    guard: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Record that the cell's latest ejection was not its branch's fault, so it stops counting
    toward ``cells.maxEjections``.

    The foreman's call after a diagnosis, for a known flake (a check that fails on main too) or
    trouble outside the branch the lane could not tell apart. Ejections whose cause is already
    excused (``conflict`` and the push, PR and merge plumbing) need none. Excusing the ejection
    that reached the limit answers the open ``ejection-limit`` event; the ``ejected`` event is
    still answered by a re-enqueue or a drop.
    """
    if not reason.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "reason is empty",
            "Say why the ejection was not the branch's fault, e.g. the flake's issue",
            recovery=fix_input("reason"),
        )
    with factory.store.update(f"ejection-excuse {branch}") as state:
        if guard is not None:
            guard(state)
        cell = find(state, branch)
        latest = cell.get("lastEjection")
        if latest is None and int(cell.get("ejections", 0)) > 0:
            # Ejected before the lane kept the latest ejection on the cell: read it back.
            found = factory.store.last_ejection(branch) or {}
            if "attempt" in found:
                latest = {"attempt": found["attempt"], "cause": found.get("cause")}
                latest["excused"] = None if found.get("counted", True) else found.get("excuse")
        if latest is None:
            raise Refusal(
                "NOT_FOUND",
                f"{branch} has no ejection to excuse",
                "lane-status shows each cell's ejections; excuse one after it is ejected",
                recovery=call("lane-status"),
            )
        if latest.get("excused"):
            raise Refusal(
                "ALREADY_EXCUSED",
                f"{branch}'s latest ejection (attempt {latest['attempt']}, {latest.get('cause')}) "
                f"is already excused: {latest['excused']}",
                "Nothing to do: it does not count toward cells.maxEjections",
                recovery=STOP,
            )
        now = format_time(factory.world.clock.now())
        latest = {**latest, "excused": reason, "excusedAt": now}
        cell["lastEjection"] = latest
        cell["excused"] = int(cell.get("excused", 0)) + 1
        limit = dials.value(state["dials"], "cells.maxEjections")
        counted = counted_ejections(cell)
        answered = answer(state, "ejection-excuse", now, branch=branch) if counted < limit else []
        factory.store.append_record(
            records.make(
                "ejection-excused",
                now,
                state["lane"].get("runId"),
                branch=branch,
                attempt=latest["attempt"],
                cause=latest.get("cause") or "unknown",
                reason=reason,
            )
        )
    return {
        "branch": branch,
        "attempt": latest["attempt"],
        "cause": latest.get("cause"),
        "ejections": int(cell.get("ejections", 0)),
        "excused": cell["excused"],
        "counted": counted,
        "limit": limit,
        "answered": answered,
    }


#: Minimum lease kept for a parked cell waiting on the owner (7 days).
PARK_LEASE_HOURS = 168


def _ensure_not_merge_queued(
    factory: Factory, state: dict[str, Any], branch: str, action: str
) -> None:
    """Refuse ``MERGE_QUEUED`` when ``branch`` is already in GitHub's merge queue, has
    auto-merge enabled, or is settling as merged."""
    for entry in state["queue"]:
        if entry["branch"] != branch:
            continue
        entry_state = entry.get("state")
        if entry_state == MERGE_QUEUED:
            raise Refusal(
                "MERGE_QUEUED",
                f"{branch} is in GitHub's merge queue as PR {entry.get('pr')}: it would "
                f"merge there after {action}",
                "Wait: the lane lands it when it merges and ejects it when it leaves the "
                "queue. To stop it, remove the pull request from the merge queue on "
                "GitHub, lane-resume if the lane is paused, wait for its `ejected` event "
                f"(a minute or two), then {action}",
                recovery=EXTERNAL,
            )
        if entry_state == "merging" and entry.get("pr"):
            pr = entry["pr"]
            progress = factory.world.github.merge_progress(pr)
            settling_merged = (
                progress.state == "OPEN" and progress.removal_reason.strip().lower() == "merged"
            )
            if progress.state == "MERGED" or settling_merged:
                raise Refusal(
                    "MERGE_QUEUED",
                    f"{branch} has already merged (or is settling as merged) on GitHub as "
                    f"PR {pr}: {action} would lose its landing record",
                    f"Wait for the lane to land it (lane-resume if paused); do not {action} a "
                    "merged pull request",
                    recovery=EXTERNAL,
                )
            if progress.pending:
                if progress.queued:
                    why = (
                        f"{branch} is in GitHub's merge queue as PR {pr}: it would merge "
                        f"there after {action}"
                    )
                    hint = (
                        "Wait: the lane lands it when it merges and ejects it when it "
                        "leaves the queue. To stop it, remove the pull request from the "
                        "merge queue on GitHub, lane-resume if the lane is paused, wait "
                        f"for its `ejected` event (a minute or two), then {action}"
                    )
                else:
                    why = (
                        f"{branch} has auto-merge enabled on GitHub as PR {pr}: GitHub "
                        f"could merge it after {action}"
                    )
                    hint = (
                        "Wait for the lane to track it, or disable auto-merge on GitHub "
                        f"first, then {action}"
                    )
                raise Refusal("MERGE_QUEUED", why, hint, recovery=EXTERNAL)


def _dequeue_branch(factory: Factory, state: dict[str, Any], branch: str) -> None:
    """Stop any running validation for ``branch``, delete its queue refs, release its validation
    lock slots and remove it from ``queue`` and ``held``."""
    dropped_slots = [
        entry["slot"]
        for entry in state["queue"]
        if entry["branch"] == branch and entry.get("state") == "validating" and entry.get("slot")
    ]
    for entry in [*state["queue"], *state["held"]]:
        if entry["branch"] == branch:
            if (
                entry.get("machineRun")
                and factory.world.loam_os is not None
                and entry.get("state") == "validating"
            ):
                with contextlib.suppress(WorldError):
                    factory.world.loam_os.run_stop(str(entry["machineRun"]), reason="dropped")
            elif entry.get("run") and not str(entry["run"]).startswith("loam-os:"):
                factory.world.processes.kill(entry["run"])
            if entry.get("machineId"):
                from botcore_factory.lane_machine import destroy_machine

                destroy_machine(factory.world, entry, reason="dropped", force=True)
            factory.world.git.delete_queue_ref(branch, entry["head"])
    if dropped_slots and factory.world.validation_lock is not None:
        lane_pid = state["lane"].get("pid")
        if lane_pid is None:
            holder = HostLock(
                factory.store.root.parent / "lane.lock", factory.world.processes
            ).live_holder()
            repo = factory.world.github.repository()
            if holder is not None and holder.get("repository") in (None, repo):
                lane_pid = holder.get("pid")
        if isinstance(lane_pid, int) and not isinstance(lane_pid, bool):
            with contextlib.suppress(WorldError):
                repo = factory.world.github.repository()
                for slot in dropped_slots:
                    factory.world.validation_lock.release(f"slot:{slot}", repo, lane_pid)
    for listing in (state["queue"], state["held"]):
        listing[:] = [entry for entry in listing if entry.get("branch") != branch]


MAX_DROPPED_PUSHED_HEADS = 50


def _remember_pushed_head(
    factory: Factory, state: dict[str, Any], branch: str, cell: dict[str, Any], now: str
) -> None:
    """Keep the lane's last push on ``branch`` across ``lane-drop`` so a re-registered cell
    can lease-replace its still-open gateway pull request (lushly-dev/afd#4864).

    A drop before any push leaves an earlier saved lease untouched (double-drop). Entries carry
    their drop timestamp so pruning survives ``StateStore``'s ``sort_keys=True`` persistence,
    and only branches with no open pull request and no live cell are evicted past the cap.
    """
    pushed = cell.get("pushedHead")
    if not (isinstance(pushed, str) and pushed):
        for listing in (state["queue"], state["held"]):
            for entry in listing:
                candidate = entry.get("pushedHead")
                if entry.get("branch") == branch and isinstance(candidate, str) and candidate:
                    pushed = candidate
                    break
            if isinstance(pushed, str) and pushed:
                break
    if not (isinstance(pushed, str) and pushed):
        return
    raw = state["lane"].get("pushedHeads")
    saved: dict[str, Any] = dict(raw) if isinstance(raw, dict) else {}
    saved[branch] = {"head": pushed, "at": now}
    if len(saved) > MAX_DROPPED_PUSHED_HEADS:
        try:
            open_branches: frozenset[str] | None = _open_pr_branches(factory)
        except WorldError:
            open_branches = None
        if open_branches is not None:
            active = {str(c.get("branch") or "") for c in state["cells"]}
            keep = open_branches | active | {branch}
            prunable = sorted(
                (name for name in saved if name not in keep),
                key=lambda name: (
                    str(saved[name].get("at") or "") if isinstance(saved[name], dict) else "",
                    name,
                ),
            )
            for stale in prunable[: len(saved) - MAX_DROPPED_PUSHED_HEADS]:
                saved.pop(stale, None)
    state["lane"]["pushedHeads"] = saved


def drop(
    factory: Factory,
    branch: str,
    reason: str,
    guard: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Dequeue the branch, release its claims and forget the cell; its worktree is left alone.

    Each issue gets one release comment and goes back to ``status:planned``, unless another
    branch's live claim still holds it. A drop that frees the last seat opens a ``queue-room``
    event; the ejections it answers are closed.
    """
    if not reason.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "reason is empty",
            "Say why the cell is dropped",
            recovery=fix_input("reason"),
        )
    with factory.store.update(f"lane-drop {branch}") as state:
        if guard is not None:
            guard(state)
        cell = find(state, branch)
        _ensure_not_merge_queued(factory, state, branch, "lane-drop")
        was_full = len(holding_seats(state)) >= dials.value(state["dials"], "cells.max")
        held_seat = cell in holding_seats(state)
        # Interactive sessions manage their own /session issue claims; dropping a session entry
        # only dequeues the branch and retires its hand-off refs without failing on NOT_HOLDER.
        released = [] if cell.get("session") else _release(factory, cell, reason)
        now = format_time(factory.world.clock.now())
        _remember_pushed_head(factory, state, branch, cell, now)
        _dequeue_branch(factory, state, branch)
        with contextlib.suppress(WorldError):
            factory.world.git.delete_handoff_ejection(branch)
        state["cells"].remove(cell)
        answered = answer(state, "lane-drop", now, branch=branch)
        if was_full and held_seat:
            emit(
                state, now, "queue-room", branch=branch, detail=f"A seat is free: {branch} dropped"
            )
        factory.store.append_record(
            records.make("dropped", now, state["lane"].get("runId"), branch=branch, reason=reason)
        )
    return {
        "dropped": True,
        "released": released,
        "answered": answered,
        **revoke_writers(factory, branch, cell.get("worktree")),
    }


def _has_park_comment(comments: list[Any], branch: str, question: str) -> bool:
    """True when the latest park comment on the issue already matches ``(branch, question)``."""
    for comment in reversed(comments):
        parsed = parse_park_question(comment.body)
        if parsed is not None:
            return parsed == (branch, question)
    return False


def _park_issues(
    factory: Factory,
    cell: dict[str, Any],
    claim: Claim,
    question: str,
    lease_hours: int,
) -> list[int]:
    """Post one comment with the extended lease and question, assign the owner, and add
    ``needs:decision`` on each issue. Fails before state mutation if GitHub refuses a write.

    Order: renew lease (when using gateway ``issue-claim``) and post question comment first
    (skipping duplicates on retry), then assign, then ``needs:decision`` so a failed comment
    never leaves an empty decision label and the issue never exists as ``needs:decision
    unassigned``.
    """
    parked: list[int] = []
    github = factory.world.github
    issues = list(cell.get("issues", []))
    gateway_claimed = False
    if issues:
        try:
            gateway_claimed = github.claim_issues(
                issues, cell["branch"], claim.machine, lease_hours=lease_hours
            )
        except GatewayUnavailable as exc:
            raise Refusal(
                "GATEWAY_UNAVAILABLE",
                f"Parking {cell['branch']} failed: {exc}",
                "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
                "retry cell-park; do not write through gh",
                recovery=RETRY,
                parked=parked,
                **exc.details,
            ) from exc
        except WorldError as exc:
            raise Refusal(
                "WRITE_FAILED",
                f"Renewing lease for {cell['branch']} failed: {exc}. Parked before it: none",
                "The cell was kept active. Check gateway status, then cell-park again",
                recovery=EXTERNAL,
                parked=parked,
            ) from exc
    body = park_comment_body(claim, question) if gateway_claimed else park_body(claim, question)
    for number in issues:
        try:
            existing = github.comments(number)
            if not _has_park_comment(existing, cell["branch"], question):
                github.add_comment(number, body)
            github.assign_issue(number)
            github.edit_labels(number, add=[NEEDS_DECISION])
        except GatewayUnavailable as exc:
            raise Refusal(
                "GATEWAY_UNAVAILABLE",
                f"Parking #{number} for {cell['branch']} failed: {exc}. Parked before it: "
                f"{', '.join(f'#{n}' for n in parked) or 'none'}",
                "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
                "retry cell-park; do not write through gh",
                recovery=RETRY,
                parked=parked,
                **exc.details,
            ) from exc
        except WorldError as exc:
            raise Refusal(
                "WRITE_FAILED",
                f"Parking #{number} for {cell['branch']} failed: {exc}. Parked before it: "
                f"{', '.join(f'#{n}' for n in parked) or 'none'}",
                "The cell was kept active. Check gateway status, then cell-park again",
                recovery=EXTERNAL,
                parked=parked,
            ) from exc
        parked.append(number)
    return parked


def _holder_machine(factory: Factory, cell: dict[str, Any]) -> str:
    """Resolve the public machine alias that holds ``cell``'s GitHub claims.

    Uses ``claimMachine`` when saved, ``machine`` on older recovered cells (which stored the
    public claim alias there), and otherwise this machine's alias — never a raw hostname from
    ``cell['machine']`` and never adopting another machine's claim.
    """
    saved = cell.get("claimMachine")
    if saved:
        return str(saved)
    if cell.get("recovered") and cell.get("machine"):
        return str(cell["machine"])
    return factory.world.machine.alias()


def park(
    factory: Factory,
    branch: str,
    question: str,
    guard: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Park a cell waiting on an owner decision: label its issue ``needs:decision``, post the
    question with a long claim lease, free its seat, and keep its worktree."""
    cleaned = question.strip()
    if not cleaned:
        raise Refusal(
            "VALIDATION_ERROR",
            "question is empty",
            "Pass the decision question the owner needs to answer",
            recovery=fix_input("question"),
        )
    with factory.store.update(f"cell-park {branch}") as state:
        if guard is not None:
            guard(state)
        cell = find(state, branch)
        if cell.get("state") == "parked":
            raise Refusal(
                "ALREADY_PARKED",
                f"{branch} is already parked",
                "owner-queue lists parked questions waiting on the owner",
                recovery=call("owner-queue"),
            )
        _ensure_not_merge_queued(factory, state, branch, "cell-park")
        was_full = len(holding_seats(state)) >= dials.value(state["dials"], "cells.max")
        held_seat = cell in holding_seats(state)
        now_dt = factory.world.clock.now()
        now = format_time(now_dt)
        lease_hours = max(int(dials.value(state["dials"], "claims.leaseHours")), PARK_LEASE_HOURS)
        lease_until = format_time(now_dt + timedelta(hours=lease_hours))
        holder_machine = _holder_machine(factory, cell)
        claim = Claim(branch, holder_machine, lease_until)
        issues = _park_issues(factory, cell, claim, cleaned, lease_hours)
        _dequeue_branch(factory, state, branch)
        cell["state"] = "parked"
        cell["question"] = cleaned
        cell["parkedAt"] = now
        cell["leaseUntil"] = lease_until
        answered = answer(state, "cell-park", now, branch=branch)
        if was_full and held_seat:
            emit(state, now, "queue-room", branch=branch, detail=f"A seat is free: {branch} parked")
        factory.store.append_record(
            records.make(
                "parked",
                now,
                state["lane"].get("runId"),
                branch=branch,
                question=cleaned,
                issues=issues,
                leaseUntil=lease_until,
            )
        )
    return {
        "parked": True,
        "branch": branch,
        "issues": issues,
        "leaseUntil": lease_until,
        "answered": answered,
        **revoke_writers(factory, branch, cell.get("worktree")),
    }


def _open_pr_branches(factory: Factory) -> frozenset[str]:
    return frozenset(pr.branch for pr in factory.world.github.open_pull_requests() if pr.branch)


def _held_beside(factory: Factory, number: int, branch: str, with_pr: frozenset[str]) -> bool:
    """Whether another branch's live claim holds ``number`` once ``branch`` lets go.

    The label is then that holder's and stays: without it neither this plugin nor
    scripts/issue-claim.mjs reads the claim, and the issue would be dispatched a second time.
    ``with_pr`` names the branches with an open pull request, read once per release.
    """
    comments = factory.world.github.comments(number)
    return live_claim_beside(comments, branch, factory.world.clock.now(), with_pr) is not None


def _released_status(labels: Iterable[str]) -> str:
    """The status a released issue returns to: ``status:parked`` when the owner parked it
    meanwhile (#4773), ``status:triage`` when blocked, otherwise ``status:planned``."""
    names = set(labels)
    if PARKED in names:
        return PARKED
    return TRIAGE if names & set(NOT_PLANNABLE) else PLANNED


def _release(factory: Factory, cell: dict[str, Any], reason: str) -> list[int]:
    """Release each issue the cell claimed: via gateway ``issue-release`` when supported, else
    one release comment and ``status:planned`` (or ``status:triage`` when blocked/parked)
    unless another branch's live claim still holds the issue."""
    released: list[int] = []
    github = factory.world.github
    machine = _holder_machine(factory, cell)
    with_pr: frozenset[str] | None = None
    for number in cell.get("issues", []):
        try:
            not_claimed = False
            try:
                handled = github.release_issue(number, cell["branch"], machine, reason)
            except GatewayError as exc:
                if exc.code == "NOT_CLAIMED":
                    # Already released, or a pre-cutover owner gh claim the gateway does not see.
                    handled = True
                    not_claimed = True
                elif exc.code == "NOT_HOLDER":
                    holder = exc.details.get("holder")
                    holder_branch = holder.get("branch") if isinstance(holder, dict) else None
                    if holder_branch == cell["branch"]:
                        # Same branch held under a different machine alias: never swallow and
                        # leave the claim dangling until its lease expires.
                        raise
                    # Superseded by another branch's live claim; leave its label intact.
                    handled = True
                else:
                    raise
            if handled:
                issue = github.get_issue(number)
                if not_claimed and issue.state == "OPEN" and IN_PROGRESS in issue.labels:
                    if with_pr is None:
                        with_pr = _open_pr_branches(factory)
                    if not _held_beside(factory, number, cell["branch"], with_pr):
                        target_status = _released_status(issue.labels)
                        github.edit_labels(number, add=[target_status], remove=[IN_PROGRESS])
                elif (
                    issue.state == "OPEN"
                    and PLANNED in issue.labels
                    and any(label in NOT_PLANNABLE for label in issue.labels)
                ):
                    github.edit_labels(number, add=[TRIAGE], remove=[PLANNED])
            else:
                # Fixture world path: comment first, then restore label unless another branch holds.
                github.add_comment(number, release_body(cell["branch"], reason))
                if with_pr is None:
                    with_pr = _open_pr_branches(factory)
                if not _held_beside(factory, number, cell["branch"], with_pr):
                    issue = github.get_issue(number)
                    # Never pair status:planned with needs:decision / needs:operator / blocked:
                    # restore status:triage so triage re-plans it once the blocker is answered.
                    target_status = _released_status(issue.labels)
                    github.edit_labels(number, add=[target_status], remove=[IN_PROGRESS])
        except GatewayUnavailable as exc:
            raise Refusal(
                "GATEWAY_UNAVAILABLE",
                f"Releasing #{number} from {cell['branch']} failed: {exc}. Released before it: "
                f"{', '.join(f'#{n}' for n in released) or 'none'}",
                "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
                "retry lane-drop; do not write through gh",
                recovery=RETRY,
                released=released,
                **exc.details,
            ) from exc
        except WorldError as exc:
            raise Refusal(
                "WRITE_FAILED",
                f"Releasing #{number} from {cell['branch']} failed: {exc}. Released before it: "
                f"{', '.join(f'#{n}' for n in released) or 'none'}",
                "The cell was kept. Check gateway status, then lane-drop again",
                recovery=EXTERNAL,
                released=released,
            ) from exc
        released.append(number)
    return released


def _claim(
    factory: Factory, issues: list[int], claim: Claim, lease_hours: float | None = None
) -> None:
    """Claim all of a cell's ``issues`` at once through gateway ``issue-claim`` when supported,
    or label and comment each issue with rollback in fixture worlds."""
    github = factory.world.github
    try:
        if github.claim_issues(issues, claim.branch, claim.machine, lease_hours=lease_hours):
            return
    except GatewayUnavailable as exc:
        raise Refusal(
            "GATEWAY_UNAVAILABLE",
            f"Claiming {', '.join(f'#{n}' for n in issues)} for {claim.branch} failed: {exc}",
            "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
            "retry cell-register; do not write through gh",
            recovery=RETRY,
            **exc.details,
        ) from exc
    except GatewayError as exc:
        if exc.code == "ALREADY_CLAIMED":
            raise Refusal(
                "ALREADY_CLAIMED",
                exc.error_message,
                "Take another issue from issue-check's dispatchable list; an expired or "
                "unrecorded claim shows in issue-check's staleClaims for the foreman to release",
                recovery=call("issue-check"),
                holder=exc.details.get("holder"),
            ) from exc
        raise Refusal(
            "WRITE_FAILED",
            f"Claiming {', '.join(f'#{n}' for n in issues)} for {claim.branch} failed: {exc}",
            "No cell was recorded. Check gateway status, then register again",
            recovery=EXTERNAL,
        ) from exc
    except WorldError as exc:
        raise Refusal(
            "WRITE_FAILED",
            f"Claiming {', '.join(f'#{n}' for n in issues)} for {claim.branch} failed: {exc}",
            "No cell was recorded. Check gateway status, then register again",
            recovery=EXTERNAL,
        ) from exc
    labelled: list[int] = []
    commented: list[int] = []
    for number in issues:
        try:
            # A dispatchable issue carries status:planned and no other status label.
            github.edit_labels(number, add=[IN_PROGRESS], remove=[PLANNED])
            labelled.append(number)
            github.add_comment(number, claim_body(claim))
            commented.append(number)
        except WorldError as exc:
            left = _unclaim(factory, labelled, commented, claim.branch)
            raise Refusal(
                "WRITE_FAILED",
                f"Claiming #{number} for {claim.branch} failed: {exc}. "
                + (
                    f"Could not put back: {', '.join(left)}"
                    if left
                    else "Every claim it wrote was put back"
                ),
                "No cell was recorded. Check gateway status, then register again"
                + (
                    "; issue-check lists what was left claimed in staleClaims once its lease "
                    "runs out, or release it by hand"
                    if left
                    else ""
                ),
                recovery=EXTERNAL,
                left=left,
            ) from exc


def _unclaim(factory: Factory, labelled: list[int], commented: list[int], branch: str) -> list[str]:
    """Undo a failed registration's claims; what could not be undone is returned."""
    github = factory.world.github
    left: list[str] = []
    with_pr: frozenset[str] | None = None
    for number in labelled:
        try:
            if number in commented:
                github.add_comment(number, release_body(branch, "registration failed"))
            if with_pr is None:
                with_pr = _open_pr_branches(factory)
            if not _held_beside(factory, number, branch, with_pr):
                github.edit_labels(number, add=[PLANNED], remove=[IN_PROGRESS])
        except WorldError:
            left.append(f"#{number}")
    return left


def _percent(value: float) -> str:
    return f"{value:g}%"
