"""Foreman-only completed-scope transitions. No production writer authority is installed."""

from __future__ import annotations

import re
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from botcore_factory import dials, foreman
from botcore_factory.claims import Claim, format_time, parse_time
from botcore_factory.events import emit
from botcore_factory.runtime import STOP, Factory, Refusal

HELD = "scope-held"
_REQUIRED = (
    "branch",
    "thread",
    "worktree",
    "writer",
    "machine",
    "claimMachine",
    "leaseUntil",
    "registeredAt",
    "plan",
)
_SHA = re.compile("[0-9a-f]{40}")


@dataclass(frozen=True)
class Evidence:
    """Independently verified, non-secret evidence for one transition."""

    proof: str
    repo: str
    run: str
    session: str
    binding: dict[str, Any]
    head: str
    scope: str
    valid_until: str
    # None denotes completion. A resume must explicitly name the earlier hold.
    resumes: str | None
    completed: bool
    quiescent: bool
    fenced: bool
    authorized: bool
    claim_until: str | None = None


class ScopeAuthority(Protocol):
    """Trusted injection only. Never construct this from command inputs.

    Serialize all writers (including direct Git, sessions, fallback tokens and handoffs),
    validate the exact scope, holder, claim incarnation, admission and prior use, and
    durably freeze before yielding. Retain exclusion on failure, ambiguity and restart.
    Only a committed matching resume receipt may reopen writes, after the state commit.
    No authority may issue or redeem an operation twice, even after state rollback.
    """

    def exclusive(self, proof: str) -> AbstractContextManager[Evidence]: ...

    def host_move(self, repo: str) -> AbstractContextManager[bool]:
        """Serialize host moves with all completions. True only with no holds or uncertainty."""
        ...


def _refuse(reason: str) -> Refusal:
    return Refusal(
        "SCOPE_PROTECTED",
        reason,
        "Keep the work and claim intact. Reconcile with the exclusive foreman.",
        recovery=STOP,
    )


def protected(cell: dict[str, Any]) -> bool:
    return cell.get("state") == HELD or "scopeHold" in cell


def require_active(cell: dict[str, Any]) -> None:
    if protected(cell):
        raise _refuse("This cell requires an authorized completed-scope resume")


def check_branch(state: dict[str, Any], branch: str) -> None:
    for cell in state["cells"]:
        if cell.get("branch") == branch:
            require_active(cell)


def _binding(cell: dict[str, Any]) -> dict[str, Any]:
    return {key: cell.get(key) for key in (*_REQUIRED, "issues")}


def _present(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _complete(binding: dict[str, Any]) -> bool:
    issues = binding.get("issues")
    return (
        all(_present(binding.get(k)) for k in _REQUIRED)
        and isinstance(issues, list)
        and bool(issues)
        and all(type(n) is int and n > 0 for n in issues)
        and len(set(issues)) == len(issues)
    )


def verified_hold(state: dict[str, Any], cell: dict[str, Any]) -> bool:
    """An unknown or inconsistent hold still costs a seat."""
    hold = cell.get("scopeHold")
    return (
        cell.get("state") == HELD
        and isinstance(hold, dict)
        and _complete(_binding(cell))
        and hold.get("binding") == _binding(cell)
        and all(_present(hold.get(k)) for k in ("proof", "scope", "repo", "at", "head"))
        and _SHA.fullmatch(hold["head"]) is not None
        and _present(hold.get("run"))
        and _present(hold.get("claimUntil"))
        and not cell.get("session")
        and not any(overlaps(cell, e) for e in (*state["queue"], *state["held"]))
        and not cell.get("writerPending")
        and isinstance(state.get("scopeTransitions"), dict)
        and state["scopeTransitions"].get(hold["proof"]) == hold
        and not any(
            not isinstance(row, dict) or row.get("resumes") == hold["proof"]
            for row in state["scopeTransitions"].values()
        )
        and hold.get("state") == HELD
        and hold.get("resumes") is None
    )


def _check_cell(state: dict[str, Any], branch: str, resume: bool) -> dict[str, Any]:
    matches = [c for c in state["cells"] if c.get("branch") == branch]
    if len(matches) != 1:
        raise _refuse("Expected one registered branch")
    cell: dict[str, Any] = matches[0]
    if cell.get("session") or cell.get("writerPending") or not _complete(_binding(cell)):
        raise _refuse("A fully attached fleet cell with a known writer is required")
    if resume:
        if not verified_hold(state, cell):
            raise _refuse("No matching completed scope")
    elif protected(cell) or cell.get("state") != "working":
        raise _refuse("Only active working cells can complete their scope")
    if any(
        c is not cell
        and (
            set(cell["issues"]).intersection(c.get("issues") or [])
            or any(c.get(k) == cell[k] for k in ("worktree", "writer", "thread"))
        )
        for c in state["cells"]
    ):
        raise _refuse("Another cell shares this work")
    return cell


def overlaps(cell: dict[str, Any], entry: dict[str, Any]) -> bool:
    issues = entry.get("issues", [])
    return (
        not entry.get("branch")
        or entry["branch"] == cell["branch"]
        or not isinstance(issues, list)
        or any(type(i) is not int or i <= 0 for i in issues)
        or any(i in cell["issues"] for i in issues)
    )


def check_target(
    state: dict[str, Any], thread: str | None, path: str | None, issues: list[int] | None = None
) -> None:
    for other in state["cells"]:
        if not protected(other):
            continue
        if (
            thread
            and other.get("thread") == thread
            or path
            and (
                not other.get("worktree")
                or Path(other["worktree"]).resolve() == Path(path).resolve()
            )
            or issues
            and set(issues).intersection(other.get("issues") or [])
        ):
            raise _refuse("A completed cell owns this target")


def _verify(
    factory: Factory,
    state: dict[str, Any],
    cell: dict[str, Any],
    ev: Evidence,
    proof: str,
    session: str,
    resume: bool,
) -> None:
    lane = state["lane"]
    world = factory.world
    hold = cell.get("scopeHold", {})
    if (
        not isinstance(ev, Evidence)
        or ev.proof != proof
        or ev.session != session
        or ev.repo != world.github.repository()
        or not _present(ev.run)
        or ev.run != lane.get("runId")
        or ev.binding != _binding(cell)
        or not _complete(ev.binding)
        or not _present(ev.scope)
        or not _present(ev.head)
        or not _SHA.fullmatch(ev.head)
        or ev.resumes != hold.get("proof")
        or ev.authorized is not True
        or ev.fenced is not True
        or ev.quiescent is not True
        or ev.completed is not True
    ):
        raise _refuse("Missing or conflicting completion, authorization or fence evidence")
    if resume and (ev.scope, ev.repo, ev.head) != (hold["scope"], hold["repo"], hold["head"]):
        raise _refuse("Resume does not match the held work")
    branch, path = cell["branch"], cell["worktree"]
    if (
        cell["machine"] != world.machine.id()
        or cell["claimMachine"] != world.machine.alias()
        or world.git.branch(path) != branch
        or world.git.head(path) != ev.head
        or world.git.uncommitted(path)
        or cell.get("head", ev.head) != ev.head
    ):
        raise _refuse("Worktree or holder changed")
    pending = [*state["queue"], *state["held"], *world.git.queue_refs(), *world.git.handoff_inbox()]
    if any(overlaps(cell, entry) for entry in pending):
        raise _refuse("Outstanding or unknown handoff")
    claims = world.github.list_claims(stale=False)
    # Registration estimates its lease locally. Only the independently observed
    # gateway lease, including its own precision, binds the current claim.
    expected = Claim(
        branch,
        cell["claimMachine"],
        ev.claim_until if ev.claim_until is not None else cell["leaseUntil"],
    )
    if resume and expected.lease_until != hold["claimUntil"]:
        raise _refuse("Claim lease changed while held")
    if claims is None or {n for n, c in claims.items() if c.branch == branch} != set(
        cell["issues"]
    ):
        raise _refuse("Claim membership changed")
    if any(claims.get(i) != expected for i in cell["issues"]):
        raise _refuse("Missing or changed claim")
    now = world.clock.now()
    try:
        expired = expected.expired(now) or parse_time(ev.valid_until) <= now
    except (AttributeError, ValueError, TypeError):
        expired = True
    if expired:
        raise _refuse("Expired or uncertain authority")


def transition(
    factory: Factory, branch: str, proof: str, session: str, *, resume: bool
) -> dict[str, Any]:
    """Recheck under both locks. Neither transition launches work or closes events."""
    from botcore_factory import cells

    command = "cell-scope-resume" if resume else "cell-scope-hold"
    guard = foreman.leased(factory, session, command)
    authority = factory.scope_authority
    if authority is None or not _present(proof):
        raise _refuse("No trusted completed-scope authority or proof")
    with authority.exclusive(proof) as ev, factory.store.update(command) as state:
        guard(state)
        ledger = state.setdefault("scopeTransitions", {})
        if proof in ledger:
            raise _refuse("Transition already committed")
        lane = state["lane"]
        if (
            not lane.get("running")
            or lane.get("paused")
            or lane.get("draining")
            or lane.get("stopRequested")
        ):
            raise _refuse("The lane is not accepting transitions")
        cell = _check_cell(state, branch, resume)
        if resume:
            choice = cells._check_capacity(factory, state, plan_id=cell["plan"])
            if choice.plan is None or choice.plan.id != cell["plan"]:
                raise _refuse("The original plan is not available")
        _verify(factory, state, cell, ev, proof, session, resume)
        guard(state)
        now = format_time(factory.world.clock.now())
        receipt = {
            "branch": branch,
            "proof": proof,
            "state": "working" if resume else HELD,
            "at": now,
            "head": ev.head,
            "scope": ev.scope,
            "resumes": ev.resumes,
            "repo": ev.repo,
            "run": ev.run,
            "claimUntil": ev.claim_until if ev.claim_until is not None else cell["leaseUntil"],
        }
        ledger[proof] = {**receipt, "binding": _binding(cell)}
        if resume:
            del cell["scopeHold"]
            cell["state"] = "working"
        else:
            most = dials.value(state["dials"], "cells.max")
            before = len(cells.holding_seats(state))
            cell.update(state=HELD, scopeHold=ledger[proof])
            if before >= most > len(cells.holding_seats(state)):
                emit(
                    state, now, "queue-room", detail=f"A seat is free: {branch} completed its scope"
                )
    return receipt


def receipt(factory: Factory, proof: str, session: str) -> dict[str, Any]:
    """Return committed evidence only. No receipt is never permission to repeat an effect."""
    guard = foreman.leased(factory, session, "cell-scope-receipt")
    state = factory.store.read()
    guard(state)
    row = state.get("scopeTransitions", {}).get(proof)
    if not isinstance(row, dict) or row.get("proof") != proof:
        raise _refuse("Commit remains unconfirmed")
    return {key: value for key, value in row.items() if key != "binding"}


def check_attachment(cell: dict[str, Any]) -> None:
    if cell.get("writerPending"):
        raise Refusal(
            "WRITER_PENDING",
            "Writer issuance is unresolved",
            "Reconcile the previous attachment before replacing its writer",
            recovery=STOP,
        )
