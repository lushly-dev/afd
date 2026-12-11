"""The Local Trunk landing loop: one step at a time, in T1 arrival order.

When ``factory.trunk_mode`` is True (``world.trunk is not None``), ``Step.run()`` delegates to
``step_trunk`` instead of GitHub's PR / merge-queue path:

1. ``queue_held()`` admits held entries when the queue has room.
2. For the front entry in arrival order (T1 serializes behind all changes in flight):
   - ``queued``: builds the candidate commit on the current tip of ``main`` via
     ``world.trunk.build_candidate`` (no checkout). A conflict ejects with ``reason: conflict``
     and the conflicting paths (excused, so ``countedEjections`` stays unchanged). A clean
     candidate verifies review (when configured) and advances to ``validating``.
   - ``validating``: checks whether ``main`` moved under the candidate (rebuilding if so,
     ejecting on conflict) and advances to ``ready``. (Job 02 replaces this with per-unit
     digest checks.)
   - ``ready``: atomically moves ``main`` via ``world.trunk.compare_and_swap``. If ``main``
     moved first, rebuilds the candidate on the new tip via ``land_candidate``. On landing,
     updates ``ChangeStore`` with ``state: "landed"`` and ``landed: { commit, at }``, removes
     the queue entry and queue ref, frees the cell's seat (keeping its thread/worktree and
     leaving its issue open/claimed until the slow tier passes in Job 03), and raises no event.
"""

from __future__ import annotations

import contextlib
from typing import TYPE_CHECKING, Any

from botcore_factory.cells import threads
from botcore_factory.changes import ChangeSubmission
from botcore_factory.handoff_intake import waiting_branches
from botcore_factory.trunk_commands import format_conflict_list
from botcore_factory.trunk_git import land_candidate
from botcore_factory.world import Trunk, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step


def step_trunk(step: Step) -> None:
    """Run one Local Trunk step on ``step`` (under the lane state lock)."""
    trunk = step.world.trunk
    if trunk is None:
        return
    step.queue_held()
    if not step.state["queue"]:
        return
    entry = step.state["queue"][0]
    branch = entry["branch"]
    state = entry.get("state", "queued")
    if state == "queued" and branch in waiting_branches(step.state):
        return
    change_id = entry.get("change")
    if not change_id:
        record = step.factory.changes.create_or_reuse_for_branch(
            ChangeSubmission(
                branch=branch,
                state=entry.get("state", "queued"),
                head=entry["head"],
                base=entry.get("base"),
                issues=entry.get("issues") or [],
                title=entry.get("title"),
                units=entry.get("units") or [],
                run_id=step.lane.get("runId"),
                at=step.at,
            )
        )
        change_id = record["change"]
        entry["change"] = change_id
    cell = step.cell(branch)
    if cell is not None and not cell.get("change"):
        cell["change"] = change_id

    base_ref = f"refs/heads/{step.config.base_branch}"
    tip = trunk.tip(base_ref)

    if state == "queued":
        _step_queued(step, trunk, entry, cell, change_id, tip)
    elif state == "validating":
        _step_validating(step, trunk, entry, cell, change_id, tip)
    elif state == "ready":
        _step_ready(step, trunk, entry, cell, change_id, base_ref)


def _step_queued(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    cell: dict[str, Any] | None,
    change_id: str,
    tip: str,
) -> None:
    branch = entry["branch"]
    candidate = trunk.build_candidate(
        entry["head"],
        tip,
        change=change_id,
        issues=entry.get("issues") or [],
        sessions=threads(cell),
    )
    if not candidate.clean:
        if candidate.conflicts:
            detail = format_conflict_list(candidate.conflicts)
            step.eject(entry, "conflict", detail)
            return
        step.eject(entry, "entry-invalid", candidate.refused or "candidate could not be built")
        return
    if step.config.checks_reviews and not step.review_verified(entry, tip):
        return
    entry["candidate"] = candidate.commit
    entry["candidateBase"] = candidate.base or tip
    entry["tree"] = candidate.tree
    entry["state"] = "validating"
    if cell is not None:
        cell["state"] = "validating"
    step.factory.changes.set_state(
        change_id, "validating", at=step.at, base=candidate.base or tip, head=entry["head"]
    )
    step.actions.append(f"trunk-candidate {branch} ({change_id})")


def _step_validating(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    cell: dict[str, Any] | None,
    change_id: str,
    tip: str,
) -> None:
    branch = entry["branch"]
    if entry.get("candidateBase") != tip or not entry.get("candidate"):
        candidate = trunk.build_candidate(
            entry["head"],
            tip,
            change=change_id,
            issues=entry.get("issues") or [],
            sessions=threads(cell),
        )
        if not candidate.clean:
            if candidate.conflicts:
                detail = format_conflict_list(candidate.conflicts)
                step.eject(entry, "conflict", detail)
                return
            step.eject(entry, "entry-invalid", candidate.refused or "candidate could not be built")
            return
        entry["candidate"] = candidate.commit
        entry["candidateBase"] = candidate.base or tip
        entry["tree"] = candidate.tree
    entry["state"] = "ready"
    if cell is not None:
        cell["state"] = "ready"
    step.factory.changes.set_state(change_id, "ready", at=step.at)
    step.actions.append(f"trunk-ready {branch} ({change_id})")


def _step_ready(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    cell: dict[str, Any] | None,
    change_id: str,
    base_ref: str,
) -> None:
    branch = entry["branch"]
    candidate_commit = str(entry.get("candidate") or "")
    candidate_base = str(entry.get("candidateBase") or "")
    candidate_tree = str(entry.get("tree") or "")

    landed_commit = ""
    landed_tree = ""
    landed_base = ""
    if candidate_commit and candidate_base:
        cas = trunk.compare_and_swap(base_ref, candidate_commit, candidate_base)
        if cas.landed or cas.current == candidate_commit:
            # Either CAS just moved main, or a prior step moved main and crashed before
            # persisting state.json: treat as already landed so we never land a duplicate commit.
            landed_commit = candidate_commit
            landed_tree = candidate_tree
            landed_base = candidate_base
        else:
            outcome = land_candidate(
                trunk,
                entry["head"],
                ref=base_ref,
                change=change_id,
                issues=entry.get("issues") or [],
                sessions=threads(cell),
                expected_base=cas.current,
            )
            if not outcome.landed:
                if outcome.conflicts:
                    step.eject(entry, "conflict", format_conflict_list(outcome.conflicts))
                    return
                step.eject(entry, "entry-invalid", outcome.refused or "candidate could not land")
                return
            landed_commit, landed_tree, landed_base = outcome.commit, outcome.tree, outcome.base
    else:
        outcome = land_candidate(
            trunk,
            entry["head"],
            ref=base_ref,
            change=change_id,
            issues=entry.get("issues") or [],
            sessions=threads(cell),
        )
        if not outcome.landed:
            if outcome.conflicts:
                step.eject(entry, "conflict", format_conflict_list(outcome.conflicts))
                return
            step.eject(entry, "entry-invalid", outcome.refused or "candidate could not land")
            return
        landed_commit, landed_tree, landed_base = outcome.commit, outcome.tree, outcome.base

    step.factory.changes.record_landing(
        change_id, commit=landed_commit, at=step.at, base=landed_base, tree=landed_tree
    )
    step.state["queue"].remove(entry)
    with contextlib.suppress(WorldError):
        step.world.git.delete_queue_ref(branch, entry["head"])
    if cell is not None:
        # Seat is freed; thread and worktree stay on record, issue stays open and claimed until
        # the slow tier passes (Job 03).
        cell["state"] = "landed"
        cell["landedCommit"] = landed_commit
        cell["landedAt"] = step.at
    # A landing writes the record and raises no event.
    step.actions.append(f"landed {branch} ({change_id}) at {landed_commit}")
