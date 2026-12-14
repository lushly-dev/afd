"""The Local Trunk landing loop: one step at a time, in T1 arrival order.

When ``factory.trunk_mode`` is True (``world.trunk is not None``), ``Step.run()`` delegates to
``step_trunk`` instead of GitHub's PR / merge-queue path:

1. ``queue_held()`` admits held entries when the queue has room.
2. For the front entry in arrival order (T1 serializes behind all changes in flight):
   - ``queued``: builds the candidate commit on the current tip of ``main`` via
     ``world.trunk.build_candidate`` (no checkout). A conflict ejects with ``reason: conflict``
     and the conflicting paths (excused, so ``countedEjections`` stays unchanged). A clean
     candidate verifies review (when configured) and advances to ``validating``.
   - ``validating``: ensures the candidate sits on the current tip of ``main`` (rebuilding if
     it moved, ejecting on conflict), reads unit declarations strictly from the base, computes
     input digests for every affected unit, reuses stored ``(check, digest)`` results for this
     change (T1 limit), runs missing unit checks in a candidate slot, writes logs under
     ``attempts/``, stores every result and records ``evidence[]`` on the change. Any failing
     check ejects with ``reason: check-failed``, the failing ``unit``, the failing line and
     ``logPath``, leaving ``main`` untouched. When every affected unit passes (including a
     change affecting no units), advances to ``ready``.
   - ``ready``: runs configured ``tree_checks`` on the exact candidate within
     ``tree_check_budget_seconds``, then atomically moves ``main`` via
     ``world.trunk.compare_and_swap``. If ``main`` moved first, rebuilds on the new tip; if all
     affected units' digests still have passing results for this change, re-runs tree checks
     and retries CAS, otherwise returns to ``validating`` to run only invalidated digests. On
     landing, updates ``ChangeStore`` with ``state: "landed"`` and ``landed: { commit, at }``,
     removes the queue entry and queue ref, frees the cell's seat (keeping its thread/worktree
     and leaving its issue open/claimed until the slow tier passes in Job 03), and raises no
     event.
"""

from __future__ import annotations

import contextlib
import re
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from botcore_factory.cells import threads
from botcore_factory.changes import ChangeSubmission
from botcore_factory.fixture_trunk import FixtureTrunk
from botcore_factory.handoff_intake import waiting_branches
from botcore_factory.lane_base import LaneTrouble, first_lines, log_path
from botcore_factory.trunk_commands import format_conflict_list
from botcore_factory.trunk_results import CheckOutcome
from botcore_factory.trunk_slow import step_slow, step_slow_revert_priority
from botcore_factory.trunk_units import (
    CandidateContext,
    CandidateUnitPlan,
    UnitDeclarationError,
    plan_candidate_units,
    resolve_unit_command,
)
from botcore_factory.world import Trunk, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step

#: Lane slot name used for running unit checks on a candidate checkout.
TRUNK_CHECK_SLOT = "unit-1"
#: Lane slot name used for running whole-tree checks on the exact candidate before landing.
TRUNK_TREE_SLOT = "tree"
#: Maximum CAS rebuild retries within one ``ready`` step before raising ``LaneTrouble``.
_MAX_CAS_REBUILDS = 8


def _safe_slug(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-") or "check"


def _write_attempt_log(step: Step, relative: str, content: str) -> str:
    target = Path(step.absolute(relative))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content if content.endswith("\n") else content + "\n", encoding="utf-8")
    return relative


def _entry_changed_paths(trunk: Trunk, entry: dict[str, Any]) -> list[str]:
    if isinstance(entry.get("changed"), list):
        return [str(p) for p in entry["changed"]]
    if isinstance(trunk, FixtureTrunk):
        return trunk.fixture_changed_paths(str(entry["branch"]), str(entry["head"]))
    return []


def _plan_for_candidate(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    *,
    tip: str,
    candidate_commit: str,
) -> CandidateUnitPlan:
    try:
        return plan_candidate_units(
            trunk,
            step.world.processes,
            step.config,
            CandidateContext(
                tip=tip,
                candidate_ref=candidate_commit,
                changed_paths=_entry_changed_paths(trunk, entry),
                head=str(entry["head"]),
                attempt=int(entry.get("attempt", 1)),
            ),
        )
    except UnitDeclarationError as exc:
        raise LaneTrouble(f"Could not read base units declaration at {tip[:12]}: {exc}") from exc


def _evaluate_unit_checks(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    change_id: str,
    candidate_commit: str,
    plan: CandidateUnitPlan,
) -> tuple[list[dict[str, Any]], tuple[str, str, str] | None]:
    """Look up or run every ``(unit, check)`` for ``plan.affected`` and store results.

    Returns ``(evidence, first_failure)`` where ``first_failure`` is
    ``(unit, failure_text, log_rel)`` for the first failed check in topological order.
    """
    branch = str(entry["branch"])
    attempt = int(entry.get("attempt", 1))
    evidence: list[dict[str, Any]] = []
    first_failure: tuple[str, str, str] | None = None

    with contextlib.ExitStack() as stack:
        slot_path: str | None = None
        for unit in plan.affected:
            for check in plan.checks:
                digest = plan.candidate_digests[(unit, check.name)]
                stored = step.factory.results.get(check.name, digest, change_id=change_id)
                eject_text = ""
                if stored is not None:
                    outcome_str: CheckOutcome = stored.result
                    detail_text = stored.detail or ""
                    eject_text = detail_text
                    log_rel = stored.log_path
                    reused = True
                else:
                    reused = False
                    log_rel = log_path(
                        branch, attempt, f"{_safe_slug(unit)}-{_safe_slug(check.name)}"
                    )
                    if isinstance(trunk, FixtureTrunk):
                        fx = trunk.fixture_check_outcome(
                            attempt=attempt, unit=unit, check=check.name
                        )
                        outcome_str = "passed" if fx.passed else "failed"
                        detail_text = fx.detail
                        eject_text = detail_text
                        log_body = f"{unit} ({check.name}): {outcome_str}" + (
                            f"\n{detail_text}" if detail_text else ""
                        )
                        _write_attempt_log(step, log_rel, log_body)
                    else:
                        if slot_path is None:
                            slot_path = stack.enter_context(
                                trunk.with_slot(TRUNK_CHECK_SLOT, candidate_commit)
                            )
                        argv = resolve_unit_command(check, unit)
                        try:
                            done = step.world.processes.run(
                                argv,
                                cwd=slot_path,
                                timeout=check.timeout_seconds,
                                label=f"unit-check:{unit}:{check.name}",
                            )
                        except WorldError as exc:
                            if "timed out" not in str(exc).lower():
                                raise
                            outcome_str = "failed"
                            detail_text = (
                                f"{check.name} timed out after {check.timeout_seconds}s for {unit}"
                            )
                            eject_text = f"{detail_text}: {exc}"
                            _write_attempt_log(step, log_rel, eject_text)
                        else:
                            output = "\n".join(
                                filter(None, (done.stdout.rstrip(), done.stderr.rstrip()))
                            )
                            _write_attempt_log(step, log_rel, output or f"exit {done.returncode}")
                            if done.returncode == 0:
                                outcome_str = "passed"
                                detail_text = ""
                                eject_text = ""
                            else:
                                outcome_str = "failed"
                                lines = first_lines(output)
                                detail_text = (
                                    lines[0]
                                    if lines
                                    else f"{check.name} failed for {unit} (exit {done.returncode})"
                                )
                                eject_text = output or detail_text
                    step.factory.results.put(
                        check.name,
                        digest,
                        unit=unit,
                        result=outcome_str,
                        change_id=change_id,
                        at=step.at,
                        detail=detail_text or None,
                        log_path=log_rel,
                    )
                row: dict[str, Any] = {
                    "unit": unit,
                    "check": check.name,
                    "digest": digest,
                    "result": outcome_str,
                    "reused": reused,
                }
                if log_rel:
                    row["logPath"] = log_rel
                if detail_text:
                    row["detail"] = detail_text
                evidence.append(row)
                if outcome_str == "failed" and first_failure is None:
                    first_failure = (
                        unit,
                        eject_text or detail_text or f"{check.name} failed for {unit}",
                        log_rel or "",
                    )
    return evidence, first_failure


def _all_unit_digests_passed(
    step: Step, change_id: str, plan: CandidateUnitPlan
) -> tuple[bool, list[dict[str, Any]]]:
    """Whether every ``(unit, check)`` in ``plan.affected`` already passed for ``change_id``."""
    evidence: list[dict[str, Any]] = []
    for unit in plan.affected:
        for check in plan.checks:
            digest = plan.candidate_digests[(unit, check.name)]
            stored = step.factory.results.get(check.name, digest, change_id=change_id)
            if stored is None or stored.result != "passed":
                return False, []
            row: dict[str, Any] = {
                "unit": unit,
                "check": check.name,
                "digest": digest,
                "result": "passed",
                "reused": True,
            }
            if stored.log_path:
                row["logPath"] = stored.log_path
            evidence.append(row)
    return True, evidence


def _merge_tree_evidence(step: Step, change_id: str, tree_rows: list[dict[str, Any]]) -> None:
    if not tree_rows:
        return
    record = step.factory.changes.get(change_id)
    existing = list(record.get("evidence") or []) if record is not None else []
    replaced_checks = {row["check"] for row in tree_rows}
    kept = [
        item
        for item in existing
        if not (item.get("unit") == "tree" and item.get("check") in replaced_checks)
    ]
    step.factory.changes.record_evidence(change_id, [*kept, *tree_rows], at=step.at)


def _run_tree_checks(
    step: Step,
    trunk: Trunk,
    entry: dict[str, Any],
    change_id: str,
    candidate_commit: str,
    candidate_tree: str,
) -> bool:
    """Run configured ``tree_checks`` on the exact candidate within the time budget.

    Returns ``True`` when all tree checks pass (or none are configured), ``False`` when a tree
    check fails and ejects the change, and raises ``LaneTrouble`` when a tree check exceeds
    the time budget or cannot start.
    """
    checks = step.config.tree_checks
    if not checks:
        return True
    branch = str(entry["branch"])
    attempt = int(entry.get("attempt", 1))
    budget = float(step.config.tree_check_budget_seconds)
    tree_rows: list[dict[str, Any]] = []
    digest = candidate_tree or candidate_commit

    with trunk.with_slot(TRUNK_TREE_SLOT, candidate_commit) as slot_path:
        # Measure the tree-check budget from after the slot checkout so slow git clean/checkout
        # does not falsely blame the first tree check as belonging in the slow tier.
        started = time.monotonic()
        for check in checks:
            remaining = budget - (time.monotonic() - started)
            if remaining <= 0:
                raise LaneTrouble(
                    f"Tree check '{check.name}' exceeded the {budget:g}s time budget; "
                    "move it to the slow tier or raise tree_check_budget_seconds, then lane-resume"
                )
            try:
                done = step.world.processes.run(
                    check.run,
                    cwd=slot_path,
                    timeout=remaining,
                    label=f"tree-check:{check.name}",
                )
            except WorldError as exc:
                if "timed out" in str(exc).lower() or (time.monotonic() - started) >= budget:
                    raise LaneTrouble(
                        f"Tree check '{check.name}' exceeded the {budget:g}s time budget ({exc}); "
                        "move it to the slow tier or raise tree_check_budget_seconds, then "
                        "lane-resume"
                    ) from exc
                raise LaneTrouble(f"Tree check '{check.name}' could not run: {exc}") from exc
            if (time.monotonic() - started) > budget:
                raise LaneTrouble(
                    f"Tree check '{check.name}' exceeded the {budget:g}s time budget; "
                    "move it to the slow tier or raise tree_check_budget_seconds, then lane-resume"
                )
            log_rel = log_path(branch, attempt, f"tree-{_safe_slug(check.name)}")
            output = "\n".join(filter(None, (done.stdout.rstrip(), done.stderr.rstrip())))
            _write_attempt_log(step, log_rel, output or f"exit {done.returncode}")
            if done.returncode != 0:
                lines = first_lines(output)
                detail = (
                    lines[0]
                    if lines
                    else f"tree check {check.name} failed (exit {done.returncode})"
                )
                tree_rows.append(
                    {
                        "unit": "tree",
                        "check": check.name,
                        "digest": digest,
                        "result": "failed",
                        "reused": False,
                        "logPath": log_rel,
                        "detail": detail,
                    }
                )
                _merge_tree_evidence(step, change_id, tree_rows)
                step.eject(
                    entry,
                    "check-failed",
                    output or detail,
                    log_rel,
                    unit=f"tree:{check.name}",
                )
                return False
            tree_rows.append(
                {
                    "unit": "tree",
                    "check": check.name,
                    "digest": digest,
                    "result": "passed",
                    "reused": False,
                    "logPath": log_rel,
                }
            )
    _merge_tree_evidence(step, change_id, tree_rows)
    return True


def step_trunk(step: Step) -> None:
    """Run one Local Trunk step on ``step`` (under the lane state lock)."""
    trunk = step.world.trunk
    if trunk is None:
        return
    base_ref = f"refs/heads/{step.config.base_branch}"
    # An automatic revert always lands ahead of everything in flight.
    if step_slow_revert_priority(step, trunk, base_ref):
        return
    step_slow(step, trunk, base_ref)
    slow_state = step.lane["slow"].get("state") if isinstance(step.lane.get("slow"), dict) else None
    hold_ready = slow_state in ("searching", "reverting")
    step.queue_held()
    if not step.state["queue"]:
        return
    entry = step.state["queue"][0]
    branch = entry["branch"]
    state = entry.get("state", "queued")
    if state == "queued" and branch in waiting_branches(step.state):
        return
    if state == "ready" and hold_ready:
        # Hold ready landings once a batch failure enters culprit search or revert.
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

    tip = trunk.tip(base_ref)
    if state == "queued":
        _step_queued(step, trunk, entry, cell, change_id, tip)
    elif state == "validating":
        _step_validating(step, trunk, entry, cell, change_id, tip)
    elif state == "ready":
        _step_ready(step, trunk, entry, cell, change_id, base_ref, tip)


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

    candidate_commit = str(entry["candidate"])
    candidate_base = str(entry["candidateBase"])
    plan = _plan_for_candidate(
        step, trunk, entry, tip=candidate_base, candidate_commit=candidate_commit
    )
    entry["units"] = list(plan.affected)

    evidence, first_failure = _evaluate_unit_checks(
        step, trunk, entry, change_id, candidate_commit, plan
    )
    step.factory.changes.record_evidence(change_id, evidence, at=step.at, units=plan.affected)
    if first_failure is not None:
        fail_unit, fail_detail, fail_log = first_failure
        step.eject(
            entry,
            "check-failed",
            fail_detail,
            fail_log or None,
            unit=fail_unit,
        )
        return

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
    tip: str,
) -> None:
    branch = entry["branch"]
    candidate_commit = str(entry.get("candidate") or "")
    candidate_base = str(entry.get("candidateBase") or "")
    candidate_tree = str(entry.get("tree") or "")

    landed_commit = ""
    landed_tree = ""
    landed_base = ""
    new_base: str | None = None

    if candidate_commit and tip == candidate_commit:
        # A prior step moved main to candidate_commit and crashed before persisting state.json:
        # record the landing without re-running tree checks or attempting another CAS.
        landed_commit = candidate_commit
        landed_tree = candidate_tree
        landed_base = candidate_base
    elif candidate_commit and candidate_base and tip == candidate_base:
        if not _run_tree_checks(step, trunk, entry, change_id, candidate_commit, candidate_tree):
            return
        cas = trunk.compare_and_swap(base_ref, candidate_commit, candidate_base)
        if cas.landed or cas.current == candidate_commit:
            landed_commit = candidate_commit
            landed_tree = candidate_tree
            landed_base = candidate_base
        else:
            new_base = cas.current
    else:
        new_base = tip

    if not landed_commit:
        assert new_base is not None
        for _ in range(_MAX_CAS_REBUILDS):
            rebuilt = trunk.build_candidate(
                entry["head"],
                new_base,
                change=change_id,
                issues=entry.get("issues") or [],
                sessions=threads(cell),
            )
            if not rebuilt.clean:
                if rebuilt.conflicts:
                    step.eject(entry, "conflict", format_conflict_list(rebuilt.conflicts))
                    return
                step.eject(entry, "entry-invalid", rebuilt.refused or "candidate could not land")
                return
            rebuilt_base = rebuilt.base or new_base
            plan = _plan_for_candidate(
                step, trunk, entry, tip=rebuilt_base, candidate_commit=rebuilt.commit
            )
            all_passed, reused_evidence = _all_unit_digests_passed(step, change_id, plan)
            if not all_passed:
                # main moved an input of an affected unit: go back to validating so only the
                # invalidated digests re-run while unchanged digests stay cached.
                entry["candidate"] = rebuilt.commit
                entry["candidateBase"] = rebuilt_base
                entry["tree"] = rebuilt.tree
                entry["units"] = list(plan.affected)
                entry["state"] = "validating"
                if cell is not None:
                    cell["state"] = "validating"
                step.factory.changes.set_state(
                    change_id, "validating", at=step.at, base=rebuilt_base, head=entry["head"]
                )
                step.actions.append(f"trunk-recheck {branch} ({change_id})")
                return
            step.factory.changes.record_evidence(
                change_id, reused_evidence, at=step.at, units=plan.affected
            )
            if not _run_tree_checks(step, trunk, entry, change_id, rebuilt.commit, rebuilt.tree):
                return
            cas = trunk.compare_and_swap(base_ref, rebuilt.commit, rebuilt_base)
            if cas.landed or cas.current == rebuilt.commit:
                landed_commit = rebuilt.commit
                landed_tree = rebuilt.tree
                landed_base = rebuilt_base
                break
            new_base = cas.current
        else:
            raise LaneTrouble(
                f"Compare-and-swap on {base_ref} for {change_id} lost {_MAX_CAS_REBUILDS} "
                "consecutive attempts"
            )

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
