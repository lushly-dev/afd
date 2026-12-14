"""The Local Trunk slow tier: batch full-suite runs, culprit search and automatic reverts.

After fast-tier landings move ``main`` past ``green``, the slow tier runs the adapter's full
``validate`` suite at the tip of ``main`` as a non-blocking background job (via ``start_job`` /
``poll`` with the adapter's ``install`` and pinned ``.nvmrc`` Node), so fast-tier landings
continue concurrently and form the next batch:

1. **Passing run (or passing on its single retry):** persists pending settlement operations before
   advancing ``green``, moves ``green`` to the commit it ran on, closes the issues each
   non-reverted landing in the batch says it closes through the gateway's ``issue-close`` port,
   and releases their claims using each cell's public ``claimMachine`` alias. Transient gateway
   errors leave pending settlements queued for retry on ``lane-resume`` independent of ``green``.
2. **Twice-failing run:** extracts the failing unit (validated against trusted base declarations
   and safe token syntax) and full multi-line failure details, verifies the probe command
   reproduces the failure at ``tip`` (falling back from ``slow_step`` to ``validate`` if needed),
   then binary-searches across *every* landing in the batch regardless of declared units until
   landing ``L[i]`` fails and ``L[i-1]`` (or ``green`` when ``i == 0``) passes.
3. **Automatic revert:** persists the pending revert candidate before CAS for crash-safe
   idempotent recovery, lands the revert commit ahead of everything in flight, marks the culprit
   ``reverted`` with ``revertedBy``, records the revert's ``reverts``, emits a counted
   ``ejected`` event with ``reason: slow-check-failed``, publishes remote ejection logs, and
   leaves the culprit's issue open and claimed.
4. **Unrepairable failures** (no single culprit, pre-existing failure at ``green``, a culprit
   that is itself an automatic revert, or a revert conflict): leave ``green`` where it is
   (``main-broken``, pausing and forward fixes belong to Jobs 04 and 21).
"""

from __future__ import annotations

import contextlib
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any

from botcore_factory import handoff, lane_machine
from botcore_factory.changes import RevertRecord
from botcore_factory.claims import live_claim_beside, release_body
from botcore_factory.fixture_trunk import FixtureSlowOutcome, FixtureTrunk
from botcore_factory.labels import IN_PROGRESS
from botcore_factory.lane_base import (
    FAILURES_KEPT,
    LaneTrouble,
    NodeUnavailable,
    count_ejection,
    counted_ejections,
    ejection_detail,
    failure_lines,
    first_lines,
)
from botcore_factory.trunk_commands import format_conflict_list
from botcore_factory.trunk_units import UnitDeclarationError, read_base_units
from botcore_factory.world import GatewayError, IssueNotFound, Trunk, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step

#: Lane slot name reserved for slow-tier validation and culprit search checkouts.
TRUNK_SLOW_SLOT = "slow"
#: Default timeout (seconds) for one slow-tier full-suite or bisect step run.
DEFAULT_SLOW_TIMEOUT_SECONDS = 3600
#: Maximum CAS rebuild retries when landing an automatic revert.
_MAX_REVERT_CAS_REBUILDS = 8
_UNIT_MARKER = re.compile(r"^\s*botcore-factory-unit\s*:\s*(\S+)", re.I | re.M)
_PACKAGE_UNIT = re.compile(r"\b(package:[A-Za-z0-9._-]+)\b")
_SAFE_UNIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$")


@dataclass(frozen=True)
class SlowRunOutcome:
    """Result of a fixture slow-tier run at ``tip``."""

    passed: bool
    retried: bool = False
    unit: str | None = None
    detail: str = ""
    log_path: str = ""
    fails_from: str | None = None


@dataclass(frozen=True)
class _LandedRevert:
    """Resolved revert landing details for idempotent record and event finalization."""

    culprit: dict[str, Any]
    culprit_change: str
    culprit_commit: str
    revert_id: str
    commit: str
    base: str
    tree: str


def _accept_unit(candidate: str | None, known_set: frozenset[str]) -> str | None:
    if not candidate:
        return None
    cleaned = candidate.strip().rstrip(",;:")
    if ".." in cleaned or not _SAFE_UNIT_RE.fullmatch(cleaned):
        return None
    if known_set and cleaned not in known_set:
        return None
    return cleaned


def extract_failing_unit(output: str, known_units: Sequence[str] = ()) -> str | None:
    """Identify the failing unit named by a slow-tier run, rejecting passing lines and flags.

    When ``known_units`` is non-empty, only a unit declared in ``known_units`` is accepted.
    Tokens starting with ``-`` or outside ``_SAFE_UNIT_RE`` are always rejected so untrusted
    test output cannot inject CLI arguments into ``slow_step``.
    """
    ordered_known = sorted(dict.fromkeys(u for u in known_units if u), key=len, reverse=True)
    known_set = frozenset(ordered_known)
    for marker in _UNIT_MARKER.finditer(output):
        accepted = _accept_unit(marker.group(1), known_set)
        if accepted is not None:
            return accepted
    # Only inspect failing lines (never passing lines like "PASS package:billing").
    for line in first_lines(output):
        for unit in ordered_known:
            if unit in line:
                accepted = _accept_unit(unit, known_set)
                if accepted is not None:
                    return accepted
        found = _PACKAGE_UNIT.search(line)
        if found:
            accepted = _accept_unit(found.group(1), known_set)
            if accepted is not None:
                return accepted
    return None


def bisect_culprit(
    commits: Sequence[str],
    *,
    green: str | None,
    probe: Callable[[str], bool],
) -> tuple[str | None, list[tuple[str, bool]]]:
    """Binary-search ``commits`` (oldest to newest) after confirming ``commits[-1]`` fails.

    Verifies ``probe(commits[-1])`` fails first so an always-passing probe never blames an
    innocent landing, then halves ``[lo, hi]`` until ``commits[lo]`` fails and ``commits[lo - 1]``
    (or ``green`` when ``lo == 0``) passes.
    """
    if not commits:
        return None, []
    probes: list[tuple[str, bool]] = []
    tip_passed = probe(commits[-1])
    probes.append((commits[-1], tip_passed))
    if tip_passed:
        return None, probes
    lo = 0
    hi = len(commits) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        passed = probe(commits[mid])
        probes.append((commits[mid], passed))
        if passed:
            lo = mid + 1
        else:
            hi = mid
    if lo == 0:
        if green is None:
            return None, probes
        green_passed = probe(green)
        probes.append((green, green_passed))
        if not green_passed:
            return None, probes
    return commits[lo], probes


def _slow_enabled(step: Step, trunk: Trunk) -> bool:
    if isinstance(trunk, FixtureTrunk):
        return trunk.has_slow_runs()
    return bool(step.config.validate_command)


def _validated_slow_log_path(step: Step, relative: str) -> Path:
    """Require ``relative`` to resolve strictly inside ``<state_root>/slow/``."""
    if not relative or "\\" in relative or "\x00" in relative:
        raise WorldError(f"Refusing invalid slow-tier log path: {relative!r}")
    posix = PurePosixPath(relative)
    if posix.is_absolute() or ".." in posix.parts or not posix.parts or posix.parts[0] != "slow":
        raise WorldError(f"Refusing to write slow-tier log outside slow/: {relative!r}")
    slow_root = (step.factory.store.root / "slow").resolve()
    target = (step.factory.store.root / posix).resolve()
    if target == slow_root or not target.is_relative_to(slow_root):
        raise WorldError(f"Refusing to write slow-tier log outside slow/: {relative!r}")
    return target


def _write_slow_log(step: Step, relative: str, content: str) -> str:
    target = _validated_slow_log_path(step, relative)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content if content.endswith("\n") else content + "\n", encoding="utf-8")
    return relative


def _next_slow_log_path(step: Step) -> str:
    seq = int(step.lane.get("slowSeq", 0)) + 1
    step.lane["slowSeq"] = seq
    return f"slow/run-{seq}/final.log"


def _slow_timeout(step: Step) -> float:
    configured = step.config.machine_step_timeouts.get("validate")
    return float(configured) if configured is not None else float(DEFAULT_SLOW_TIMEOUT_SECONDS)


def _known_units_at(step: Step, trunk: Trunk, commit: str) -> list[str] | None:
    """Return declared units at ``commit``, or ``None`` if configured ``units`` failed to read."""
    if not step.config.units and not isinstance(trunk, FixtureTrunk):
        return []
    node_path: list[str] = []
    if not isinstance(trunk, FixtureTrunk):
        slot_path = trunk.prepare_slot(TRUNK_SLOW_SLOT, commit)
        with contextlib.suppress(LaneTrouble, WorldError):
            node_path = step.base_node_path(slot_path, "slow-tier units")
    try:
        graph = read_base_units(
            trunk, step.world.processes, step.config, commit, node_path=node_path
        )
        return graph.names
    except (UnitDeclarationError, WorldError):
        return None


def _read_log_text(step: Step, relative: str) -> str:
    try:
        target = _validated_slow_log_path(step, relative)
        return target.read_text(encoding="utf-8", errors="replace")
    except (OSError, WorldError):
        return ""


def _start_slow_job(
    step: Step,
    trunk: Trunk,
    *,
    commit: str,
    argv: Sequence[str],
    log_rel: str,
    label: str,
) -> str:
    """Prepare ``TRUNK_SLOW_SLOT`` at ``commit`` and launch a non-blocking background job."""
    if lane_machine.is_machine_mode(step.config):
        raise LaneTrouble(
            "Local Trunk slow tier does not yet support validate_in = 'machine'; "
            "configure validate_in = 'slot' on the trunk host, then lane-resume"
        )
    target_log = _validated_slow_log_path(step, log_rel)
    target_log.parent.mkdir(parents=True, exist_ok=True)
    slot_path = trunk.prepare_slot(TRUNK_SLOW_SLOT, commit)
    try:
        steps = step.job_steps(label, list(argv), slot_path, TRUNK_SLOW_SLOT, "")
    except NodeUnavailable as unavailable:
        raise LaneTrouble(f"NODE_MISSING: slow tier needs {unavailable}") from unavailable
    if steps:
        steps[-1] = {**steps[-1], "timeout": _slow_timeout(step)}
    return step.world.processes.start_job(
        steps,
        cwd=slot_path,
        log=str(target_log),
        label=f"trunk-slow:{label}",
    )


def _probe_argv(step: Step, *, failing_unit: str | None, use_slow_step: bool) -> list[str]:
    if use_slow_step and step.config.slow_step and failing_unit:
        safe = _accept_unit(failing_unit, frozenset())
        if safe is not None:
            return [part.replace("{unit}", safe) for part in step.config.slow_step]
    assert step.config.validate_command is not None
    return list(step.config.validate_command)


def _run_fixture_slow_at_tip(step: Step, trunk: FixtureTrunk, tip: str) -> SlowRunOutcome | None:
    fx: FixtureSlowOutcome | None = trunk.fixture_slow_run(tip)
    if fx is None:
        return None
    log_rel = fx.log_path or _next_slow_log_path(step)
    if fx.passed:
        _write_slow_log(step, log_rel, f"PASS slow validate at {tip}")
        return SlowRunOutcome(passed=True, retried=False, log_path=log_rel)
    if fx.retry_passed:
        _write_slow_log(
            step,
            log_rel,
            f"FAIL attempt 1 at {tip}: {fx.detail}\nPASS retry at {tip}",
        )
        return SlowRunOutcome(
            passed=True,
            retried=True,
            unit=fx.unit,
            detail=fx.detail,
            log_path=log_rel,
        )
    body = (
        f"FAIL attempt 1 at {tip}: {fx.detail or 'slow suite failed'}\n"
        f"FAIL attempt 2 (retry) at {tip}: {fx.detail or 'slow suite failed'}"
    )
    if fx.unit:
        body = f"botcore-factory-unit: {fx.unit}\n{body}"
    _write_slow_log(step, log_rel, body)
    return SlowRunOutcome(
        passed=False,
        retried=True,
        unit=fx.unit,
        detail=fx.detail or f"slow suite failed at {tip[:12]}",
        log_path=log_rel,
        fails_from=fx.fails_from,
    )


def _release_fixture_claim(step: Step, number: int, branch: str, reason: str) -> None:
    github = step.world.github
    github.add_comment(number, release_body(branch, reason))
    try:
        issue = github.get_issue(number)
    except (IssueNotFound, WorldError):
        return
    if IN_PROGRESS not in issue.labels:
        return
    with contextlib.suppress(WorldError):
        comments = github.comments(number)
        if live_claim_beside(comments, branch, step.now) is None:
            github.edit_labels(number, remove=[IN_PROGRESS])


def _claim_machine(step: Step, cell: dict[str, Any] | None) -> str:
    """Public claim alias for ``cell`` (never raw private ``cell['machine']``)."""
    if cell is not None:
        alias = cell.get("claimMachine")
        if isinstance(alias, str) and alias.strip():
            return alias.strip()
    return step.world.machine.alias()


def _settle_one_change(
    step: Step,
    rec: dict[str, Any],
    *,
    commit: str,
    tip: str,
    batch: dict[str, Any],
) -> None:
    """Close and release all issues for one non-reverted landed change idempotently."""
    github = step.world.github
    change_id = str(rec["change"])
    branch = str(rec.get("branch") or "")
    cell = step.cell(branch) if branch else None
    machine = _claim_machine(step, cell)
    issues = list(rec.get("issues") or [])
    reason = f"landed {change_id} and passed full suite at {tip[:12]}"
    done_closed: list[int] = batch.setdefault("closed", {}).setdefault(change_id, [])
    done_released: list[int] = batch.setdefault("released", {}).setdefault(change_id, [])
    change_notes: list[str] = batch.setdefault("notes", {}).setdefault(change_id, [])

    for item in issues:
        number = int(item["number"])
        if bool(item.get("closes", True)) and number not in done_closed:
            try:
                github.close_issue(
                    number,
                    commit=commit,
                    change=change_id,
                    branch=branch,
                    machine=machine,
                    reason=reason,
                )
            except GatewayError as exc:
                if exc.code == "CLAIM_LOST":
                    change_notes.append(f"issue-close #{number}: CLAIM_LOST ({exc.error_message})")
                    done_closed.append(number)
                    done_released.append(number)
                    continue
                suggestion = (
                    exc.suggestion or "Check the factory gateway and run lane-resume to retry"
                )
                raise LaneTrouble(
                    f"Could not close issue #{number} for {change_id}: {exc}. {suggestion}"
                ) from exc
            done_closed.append(number)

        if number not in done_released:
            try:
                handled = github.release_issue(number, branch, machine, reason)
            except GatewayError as exc:
                if exc.code == "NOT_CLAIMED":
                    handled = True
                elif exc.code == "NOT_HOLDER":
                    holder = exc.details.get("holder")
                    holder_branch = holder.get("branch") if isinstance(holder, dict) else None
                    if holder_branch == branch:
                        suggestion = (
                            exc.suggestion
                            or "Verify the cell's claimMachine alias and run lane-resume to retry"
                        )
                        raise LaneTrouble(
                            f"Could not release claim on #{number} for {change_id}: {exc}. "
                            f"{suggestion}"
                        ) from exc
                    handled = True
                else:
                    suggestion = (
                        exc.suggestion or "Check the factory gateway and run lane-resume to retry"
                    )
                    raise LaneTrouble(
                        f"Could not release claim on #{number} for {change_id}: {exc}. {suggestion}"
                    ) from exc
            if not handled:
                _release_fixture_claim(step, number, branch, reason)
            done_released.append(number)

    step.factory.changes.record_settlement(
        change_id, at=step.at, claim="released", notes=change_notes
    )
    if (
        cell is not None
        and cell.get("state") == "landed"
        and (not cell.get("landedCommit") or cell.get("landedCommit") == commit)
    ):
        step.state["cells"].remove(cell)


def _drain_pending_settlements(step: Step, trunk: Trunk) -> None:
    """Ensure ``green`` advanced and retry any unsettled issue closes or claim releases."""
    pending = step.lane.get("pendingSettlements")
    if not isinstance(pending, list) or not pending:
        return
    remaining: list[dict[str, Any]] = []
    for index, batch in enumerate(pending):
        tip = str(batch.get("tip") or "")
        commits = [str(c) for c in batch.get("commits") or [] if isinstance(c, str) and c]
        try:
            if not batch.get("greenSet") and tip:
                trunk.set_green(tip)
                batch["greenSet"] = True
                step.actions.append(f"trunk-green {tip}")
            for commit in commits:
                for rec in step.factory.changes.find_by_commit(commit):
                    if rec.get("state") != "landed" or rec.get("settledAt"):
                        continue
                    _settle_one_change(step, rec, commit=commit, tip=tip, batch=batch)
        except (LaneTrouble, WorldError):
            # Keep this batch (with per-issue progress) and every later batch for retry on resume.
            remaining.extend(pending[index:])
            step.lane["pendingSettlements"] = remaining
            raise
    if remaining:
        step.lane["pendingSettlements"] = remaining
    else:
        step.lane.pop("pendingSettlements", None)


def _complete_passed_batch(
    step: Step, trunk: Trunk, *, tip: str, batch_commits: Sequence[str]
) -> None:
    """Durably checkpoint pending settlement before advancing ``green``, then drain settlements."""
    pending = step.lane.setdefault("pendingSettlements", [])
    if not any(isinstance(item, dict) and item.get("tip") == tip for item in pending):
        pending.append(
            {
                "tip": tip,
                "commits": list(batch_commits),
                "greenSet": False,
                "closed": {},
                "released": {},
                "notes": {},
            }
        )
    step.lane.pop("slow", None)
    # Flush pendingSettlements to state.json BEFORE advancing refs/factory/green on disk so a
    # crash after set_green can never strand open issues or held claims.
    step.factory.store.checkpoint(step.state)
    _drain_pending_settlements(step, trunk)


def _mark_unrepairable(
    step: Step,
    *,
    tip: str,
    reason: str,
    suggestion: str,
    culprit_change: str | None = None,
) -> None:
    """Leave ``green`` untouched when search or revert cannot repair ``main`` (Jobs 04/21)."""
    entry: dict[str, Any] = {
        "state": "unrepairable",
        "at": tip,
        "reason": reason,
        "suggestion": suggestion,
        "atTime": step.at,
    }
    if culprit_change:
        entry["culpritChange"] = culprit_change
    step.lane["slow"] = entry
    step.actions.append(f"trunk-slow-unrepairable {tip[:12]}: {reason}")


def _finalize_culprit(
    step: Step, slow: dict[str, Any], culprit_commit: str, *, probes_count: int
) -> None:
    tip = str(slow.get("at") or "")
    matches = step.factory.changes.find_by_commit(culprit_commit)
    if not matches:
        _mark_unrepairable(
            step,
            tip=tip,
            reason=f"commit {culprit_commit[:12]} has no change record to revert",
            suggestion=(
                "Inspect the commit on main and repair it with a manual revert or forward fix"
            ),
        )
        return

    culprit = matches[0]
    culprit_change = str(culprit["change"])
    if culprit.get("reverts"):
        _mark_unrepairable(
            step,
            tip=tip,
            reason=(
                f"failing change {culprit_change} is itself an automatic revert of "
                f"{culprit['reverts']}; refusing to revert a revert"
            ),
            suggestion=(
                "Inspect the slow-tier failure and repair main with a forward fix instead of "
                "reverting the revert"
            ),
            culprit_change=culprit_change,
        )
        return
    if culprit.get("state") == "reverted":
        _mark_unrepairable(
            step,
            tip=tip,
            reason=f"{culprit_change} is already reverted",
            suggestion="Inspect the remaining landings in the batch and repair main forward",
            culprit_change=culprit_change,
        )
        return

    slow["state"] = "reverting"
    slow["culpritChange"] = culprit_change
    slow["culpritCommit"] = culprit_commit
    slow["searchProbes"] = probes_count
    slow.pop("handle", None)
    step.actions.append(
        f"trunk-culprit {culprit_change} ({culprit_commit[:12]}, {probes_count} probes)"
    )


def _search_fixture_culprit(step: Step, slow: dict[str, Any]) -> None:
    """Synchronous binary search for ``FixtureTrunk`` scenarios (4-step cadence)."""
    batch_commits = [str(c) for c in slow.get("batchCommits") or [] if isinstance(c, str) and c]
    green_base = slow.get("greenBase")
    green = str(green_base) if isinstance(green_base, str) and green_base else None
    tip = str(slow.get("at") or "")
    fails_from = slow.get("failsFrom")
    chain = ([green] if green else []) + batch_commits

    def probe(commit: str) -> bool:
        if not isinstance(fails_from, str) or fails_from not in chain or commit not in chain:
            return False
        return chain.index(commit) < chain.index(fails_from)

    culprit_commit, probes = bisect_culprit(batch_commits, green=green, probe=probe)
    if culprit_commit is None:
        _mark_unrepairable(
            step,
            tip=tip,
            reason="culprit search named no single landing in the batch",
            suggestion=(
                "Inspect the slow-tier log and either revert a suspect or land a forward fix on "
                "main"
            ),
        )
        return
    _finalize_culprit(step, slow, culprit_commit, probes_count=len(probes))


def _expected_probe_commit(slow: dict[str, Any], batch: Sequence[str]) -> str:
    if not batch:
        return ""
    if not slow.get("tipVerified"):
        return batch[-1]
    if slow.get("checkingGreen"):
        green = slow.get("greenBase")
        return str(green) if isinstance(green, str) and green else ""
    lo = int(slow.get("lo", 0))
    hi = int(slow.get("hi", len(batch) - 1))
    return batch[(lo + hi) // 2]


def _start_search_probe(step: Step, trunk: Trunk, slow: dict[str, Any], commit: str) -> None:
    failing_unit = slow.get("unit") if isinstance(slow.get("unit"), str) else None
    use_slow_step = bool(slow.get("useSlowStep"))
    argv = _probe_argv(step, failing_unit=failing_unit, use_slow_step=use_slow_step)
    probe_idx = int(slow.get("probesCount", 0)) + 1
    log_dir = str(slow.get("logPath") or _next_slow_log_path(step)).rsplit("/", 1)[0]
    probe_log = f"{log_dir}/search-{probe_idx}.log"
    # Persist probingCommit/probeLog BEFORE starting the job so a startup failure (e.g.
    # NodeUnavailable) never leaves stale probingCommit behind on lane-resume.
    slow["probingCommit"] = commit
    slow["probeLog"] = probe_log
    handle = _start_slow_job(
        step,
        trunk,
        commit=commit,
        argv=argv,
        log_rel=probe_log,
        label=f"search-{probe_idx}",
    )
    slow["handle"] = handle


def _begin_real_search(
    step: Step,
    trunk: Trunk,
    *,
    slow: dict[str, Any],
    output: str,
    parsed_failures: tuple[str, ...] | None,
) -> None:
    tip = str(slow["at"])
    batch = [str(c) for c in slow.get("batchCommits") or [] if isinstance(c, str) and c]
    if not batch:
        _mark_unrepairable(
            step,
            tip=tip,
            reason="failed slow run had an empty batch",
            suggestion="Inspect main and run the slow suite again after the next landing",
        )
        return
    lines, tests = failure_lines(
        output, list(parsed_failures) if parsed_failures is not None else None
    )
    detail = lines[0] if lines else f"slow suite failed at {tip[:12]}"
    known_units = _known_units_at(step, trunk, tip)
    # Fail closed when units is configured but could not be read: never bypass the allowlist.
    failing_unit = None if known_units is None else extract_failing_unit(output, known_units)
    use_slow_step = bool(step.config.slow_step and failing_unit)

    slow.update(
        {
            "state": "searching",
            "unit": failing_unit,
            "detail": detail,
            "lines": lines,
            "failures": tests[:FAILURES_KEPT],
            "lo": 0,
            "hi": len(batch) - 1,
            "useSlowStep": use_slow_step,
            "tipVerified": not use_slow_step,
            "checkingGreen": False,
            "probesCount": 0,
        }
    )
    slow.pop("handle", None)

    if use_slow_step:
        # Verify slow_step actually reproduces the validate failure at tip before bisecting.
        _start_search_probe(step, trunk, slow, batch[-1])
    elif len(batch) == 1:
        green = slow.get("greenBase")
        if not isinstance(green, str) or not green:
            _mark_unrepairable(
                step,
                tip=tip,
                reason="culprit search has no prior green commit to compare against",
                suggestion="Inspect the slow-tier log and repair main with a forward fix",
            )
            return
        slow["checkingGreen"] = True
        _start_search_probe(step, trunk, slow, green)
    else:
        mid = (0 + len(batch) - 1) // 2
        _start_search_probe(step, trunk, slow, batch[mid])
    step.actions.append(f"trunk-slow-failed {tip[:12]} ({failing_unit or 'validate'})")


def _poll_real_running(step: Step, trunk: Trunk, slow: dict[str, Any]) -> None:
    handle = slow.get("handle")
    if not isinstance(handle, str) or not handle:
        step.lane.pop("slow", None)
        return
    try:
        done = step.world.processes.poll(handle)
    except WorldError:
        with contextlib.suppress(WorldError):
            step.world.processes.kill(handle)
        step.lane.pop("slow", None)  # Lost with a lane restart: run again on next tick.
        return
    if done is None:
        return

    tip = str(slow["at"])
    batch = [str(c) for c in slow.get("batchCommits") or [] if isinstance(c, str) and c]
    log_rel = str(slow.get("logPath") or _next_slow_log_path(step))
    if done.returncode == 0:
        _complete_passed_batch(step, trunk, tip=tip, batch_commits=batch)
        return

    attempt = int(slow.get("attempt", 1))
    if attempt == 1:
        assert step.config.validate_command is not None
        retry_handle = _start_slow_job(
            step,
            trunk,
            commit=tip,
            argv=step.config.validate_command,
            log_rel=log_rel,
            label="validate-retry",
        )
        slow["attempt"] = 2
        slow["handle"] = retry_handle
        step.actions.append(f"trunk-slow-retry {tip[:12]}")
        return

    output = "\n".join(filter(None, (done.stdout.rstrip(), done.stderr.rstrip())))
    if not output:
        output = _read_log_text(step, log_rel) or f"validate failed (exit {done.returncode})"
    _begin_real_search(step, trunk, slow=slow, output=output, parsed_failures=done.failures)


def _poll_real_searching(step: Step, trunk: Trunk, slow: dict[str, Any]) -> None:
    batch = [str(c) for c in slow.get("batchCommits") or [] if isinstance(c, str) and c]
    tip = str(slow.get("at") or "")
    handle = slow.get("handle")
    if not isinstance(handle, str) or not handle:
        target = str(slow.get("probingCommit") or _expected_probe_commit(slow, batch))
        if target:
            _start_search_probe(step, trunk, slow, target)
        return
    try:
        done = step.world.processes.poll(handle)
    except WorldError:
        with contextlib.suppress(WorldError):
            step.world.processes.kill(handle)
        target = str(slow.get("probingCommit") or _expected_probe_commit(slow, batch))
        slow.pop("handle", None)
        if target:
            _start_search_probe(step, trunk, slow, target)
        return
    if done is None:
        return

    slow.pop("handle", None)
    slow["probesCount"] = int(slow.get("probesCount", 0)) + 1
    passed = done.returncode == 0
    green_raw = slow.get("greenBase")
    green = str(green_raw) if isinstance(green_raw, str) and green_raw else None

    if not slow.get("tipVerified"):
        if passed:
            if slow.get("useSlowStep"):
                # slow_step did not reproduce validate's failure at tip: fall back to validate.
                slow["useSlowStep"] = False
                _start_search_probe(step, trunk, slow, batch[-1])
                return
            _mark_unrepairable(
                step,
                tip=tip,
                reason="failing step passed at batch tip during culprit search",
                suggestion=(
                    "Inspect the slow-tier log; the failure did not reproduce during search and "
                    "no landing was reverted"
                ),
            )
            return
        slow["tipVerified"] = True
        lo, hi = int(slow.get("lo", 0)), int(slow.get("hi", len(batch) - 1))
        if lo < hi:
            _start_search_probe(step, trunk, slow, batch[(lo + hi) // 2])
            return
        if not green:
            _mark_unrepairable(
                step,
                tip=tip,
                reason="culprit search has no prior green commit to compare against",
                suggestion="Inspect the slow-tier log and repair main with a forward fix",
            )
            return
        slow["checkingGreen"] = True
        _start_search_probe(step, trunk, slow, green)
        return

    if slow.get("checkingGreen"):
        if passed:
            _finalize_culprit(step, slow, batch[0], probes_count=int(slow["probesCount"]))
            return
        _mark_unrepairable(
            step,
            tip=tip,
            reason="failing step already fails at green; fault predates this batch",
            suggestion="Inspect the slow-tier log and repair main with a forward fix",
        )
        return

    lo = int(slow.get("lo", 0))
    hi = int(slow.get("hi", len(batch) - 1))
    mid = (lo + hi) // 2
    if passed:
        lo = mid + 1
    else:
        hi = mid
    slow["lo"] = lo
    slow["hi"] = hi

    if lo < hi:
        _start_search_probe(step, trunk, slow, batch[(lo + hi) // 2])
        return
    if lo == 0:
        if not green:
            _mark_unrepairable(
                step,
                tip=tip,
                reason="culprit search has no prior green commit to compare against",
                suggestion="Inspect the slow-tier log and repair main with a forward fix",
            )
            return
        slow["checkingGreen"] = True
        _start_search_probe(step, trunk, slow, green)
        return
    _finalize_culprit(step, slow, batch[lo], probes_count=int(slow["probesCount"]))


def _commit_on_main(trunk: Trunk, commit: str, current_tip: str) -> bool:
    if not commit:
        return False
    if current_tip == commit:
        return True
    try:
        return commit in trunk.commits_between(trunk.green(), current_tip)
    except WorldError:
        return False


def _finish_revert_records(step: Step, landed: _LandedRevert, slow: dict[str, Any]) -> None:
    """Idempotently finalize the revert record, culprit ejection, event and remote artifacts."""
    culprit = landed.culprit
    culprit_change = landed.culprit_change
    culprit_commit = landed.culprit_commit
    revert_id = landed.revert_id
    landed_commit = landed.commit
    landed_base = landed.base
    landed_tree = landed.tree
    existing_rev = step.factory.changes.get(revert_id)
    if existing_rev is None or existing_rev.get("state") != "landed":
        if existing_rev is None:
            culprit_title = str(culprit.get("title") or culprit_change)
            step.factory.changes.create_revert(
                RevertRecord(
                    reverts=culprit_change,
                    branch=f"revert/{culprit_change}",
                    title=f"Revert {culprit_title}",
                    base=landed_base,
                    commit=landed_commit,
                    tree=landed_tree,
                    change_id=revert_id,
                    run_id=step.lane.get("runId"),
                    at=step.at,
                )
            )
        else:
            step.factory.changes.record_landing(
                revert_id,
                commit=landed_commit,
                at=step.at,
                base=landed_base,
                tree=landed_tree,
            )

    failing_unit = slow.get("unit") if isinstance(slow.get("unit"), str) else None
    detail = str(slow.get("detail") or f"slow check failed for {culprit_change}")
    log_rel = str(slow.get("logPath") or "")
    stored_lines = slow.get("lines")
    stored_failures = slow.get("failures")
    if isinstance(stored_lines, list) and stored_lines:
        lines = [str(line) for line in stored_lines]
        tests = [str(t) for t in stored_failures] if isinstance(stored_failures, list) else []
    else:
        lines, tests = failure_lines(detail)
        lines = lines or [detail]
    detail_line = lines[0]

    culprit_branch = str(culprit.get("branch") or "")
    existing_ejections = culprit.get("ejections") or []
    if culprit.get("state") == "reverted" and existing_ejections:
        attempt = int(existing_ejections[-1].get("attempt", 1))
    else:
        attempt = max((int(e.get("attempt", 0)) for e in existing_ejections), default=0) + 1

    if culprit.get("state") != "reverted":
        step.factory.changes.record_reverted(
            culprit_change,
            reverted_by=revert_id,
            attempt=attempt,
            cause="slow-check-failed",
            detail=detail_line,
            at=step.at,
            log=log_rel or None,
            unit=failing_unit,
        )
        step.record(
            "ejected",
            branch=culprit_branch,
            attempt=attempt,
            cause="slow-check-failed",
            head=culprit.get("head") or culprit_commit,
            logPath=log_rel or None,
            detail=detail_line,
            counted=True,
            **({"unit": failing_unit} if failing_unit else {}),
            **({"failures": tests[:FAILURES_KEPT], "failureCount": len(tests)} if tests else {}),
        )

    already_emitted = any(
        e.get("type") == "ejected"
        and e.get("change") == culprit_change
        and e.get("reason") == "slow-check-failed"
        for e in step.state["events"]
    )
    cell = step.cell(culprit_branch) if culprit_branch else None
    ev_machine = (cell or {}).get("machine")
    if not already_emitted:
        step.event(
            "ejected",
            change=culprit_change,
            branch=culprit_branch,
            machine=ev_machine,
            reason="slow-check-failed",
            unit=failing_unit,
            detail=detail_line,
            lines=lines,
            logPath=log_rel or None,
        )
        if cell is not None:
            cell["state"] = "ejected"
            count_ejection(cell, attempt, "slow-check-failed", step.at)
            cell["checkFailed"] = {
                "head": culprit.get("head") or culprit_commit,
                "cause": "slow-check-failed",
                "attempt": attempt,
            }
            if not cell.get("session"):
                limit = step.dial("cells.maxEjections")
                if counted_ejections(cell) >= limit:
                    step.event(
                        "ejection-limit",
                        change=culprit_change,
                        branch=culprit_branch,
                        machine=ev_machine,
                        detail=ejection_detail(cell, limit),
                    )
            entry_view = {
                "branch": culprit_branch,
                "head": culprit.get("head") or culprit_commit,
                "attempt": attempt,
                "change": culprit_change,
            }
            handoff.publish_remote_ejection(
                step.factory,
                entry_view,
                cell,
                cause="slow-check-failed",
                detail=detail_line,
                log_rel=log_rel or None,
                at=step.at,
                fallback_text="\n".join(lines),
            )

    step.lane.pop("slow", None)
    step.actions.append(f"trunk-revert {revert_id} reverts {culprit_change} at {landed_commit}")


def _land_revert(step: Step, trunk: Trunk, slow: dict[str, Any], base_ref: str) -> bool:
    """Land the automatic revert ahead of everything in flight and eject the culprit.

    Persists the pending revert candidate in ``ChangeStore`` before ``compare_and_swap`` so a
    crash between CAS and state persistence reconciles idempotently on restart.
    """
    culprit_change = str(slow["culpritChange"])
    culprit_commit = str(slow["culpritCommit"])
    detail = str(slow.get("detail") or f"slow check failed for {culprit_change}")

    culprit = step.factory.changes.get(culprit_change)
    if culprit is None:
        step.lane.pop("slow", None)
        return False

    current_base = trunk.tip(base_ref)
    existing_rev = step.factory.changes.find_revert_for(culprit_change)
    if existing_rev is not None:
        landed_info = existing_rev.get("landed")
        prev_commit = (
            str(landed_info["commit"])
            if isinstance(landed_info, dict) and landed_info.get("commit")
            else str(existing_rev.get("candidate") or "")
        )
        if _commit_on_main(trunk, prev_commit, current_base):
            _finish_revert_records(
                step,
                _LandedRevert(
                    culprit=culprit,
                    culprit_change=culprit_change,
                    culprit_commit=culprit_commit,
                    revert_id=str(existing_rev["change"]),
                    commit=prev_commit,
                    base=str(existing_rev.get("base") or ""),
                    tree=str(existing_rev.get("tree") or ""),
                ),
                slow,
            )
            return True
        revert_id = (
            str(existing_rev["change"])
            if existing_rev.get("state") == "reverting"
            else step.factory.changes.next_change_id()
        )
    elif culprit.get("state") == "reverted":
        step.lane.pop("slow", None)
        return False
    else:
        revert_id = step.factory.changes.next_change_id()

    culprit_title = str(culprit.get("title") or culprit_change)
    landed_commit = ""
    landed_tree = ""
    landed_base = ""

    for _ in range(_MAX_REVERT_CAS_REBUILDS):
        candidate = trunk.build_revert_candidate(
            culprit_commit,
            current_base,
            change=revert_id,
            reverts=culprit_change,
            reason=detail,
        )
        if not candidate.clean:
            if step.factory.changes.get(revert_id) is not None:
                step.factory.changes.set_state(revert_id, "aborted", at=step.at)
            if candidate.conflicts:
                paths = format_conflict_list(candidate.conflicts)
                _mark_unrepairable(
                    step,
                    tip=current_base,
                    culprit_change=culprit_change,
                    reason=f"revert of {culprit_change} conflicts on {paths}",
                    suggestion=(
                        f"Resolve the conflict reverting {culprit_change} ({paths}) or land a "
                        "forward fix on main"
                    ),
                )
                return False
            _mark_unrepairable(
                step,
                tip=current_base,
                culprit_change=culprit_change,
                reason=candidate.refused or f"revert of {culprit_change} was refused",
                suggestion=(
                    f"Inspect {culprit_change} on main and repair with a manual revert or "
                    "forward fix"
                ),
            )
            return False
        cas_base = candidate.base or current_base
        step.factory.changes.create_revert(
            RevertRecord(
                reverts=culprit_change,
                branch=f"revert/{culprit_change}",
                title=f"Revert {culprit_title}",
                base=cas_base,
                candidate=candidate.commit,
                tree=candidate.tree,
                state="reverting",
                change_id=revert_id,
                run_id=step.lane.get("runId"),
                at=step.at,
            )
        )
        cas = trunk.compare_and_swap(base_ref, candidate.commit, cas_base)
        if cas.landed or cas.current == candidate.commit:
            landed_commit = candidate.commit
            landed_tree = candidate.tree
            landed_base = cas_base
            break
        current_base = cas.current
    else:
        raise LaneTrouble(
            f"Compare-and-swap on {base_ref} for revert {revert_id} of {culprit_change} lost "
            f"{_MAX_REVERT_CAS_REBUILDS} consecutive attempts; check concurrent trunk writers and "
            "run lane-resume"
        )

    _finish_revert_records(
        step,
        _LandedRevert(
            culprit=culprit,
            culprit_change=culprit_change,
            culprit_commit=culprit_commit,
            revert_id=revert_id,
            commit=landed_commit,
            base=landed_base,
            tree=landed_tree,
        ),
        slow,
    )
    return True


def step_slow_revert_priority(step: Step, trunk: Trunk, base_ref: str) -> bool:
    """If an automatic revert is pending, land it ahead of everything in flight.

    Returns True when a revert landed (caller yields this step so nothing lands ahead of it).
    """
    slow = step.lane.get("slow")
    if not isinstance(slow, dict) or slow.get("state") != "reverting":
        return False
    return _land_revert(step, trunk, slow, base_ref)


def step_slow(step: Step, trunk: Trunk, base_ref: str) -> None:
    """Advance the slow tier by one step without blocking fast-tier landings on real trunks."""
    # Always drain pending settlements first so transient gateway errors recover on resume
    # even when green has already advanced to tip.
    _drain_pending_settlements(step, trunk)
    if not _slow_enabled(step, trunk):
        return

    tip = trunk.tip(base_ref)
    green = trunk.green()

    slow = step.lane.get("slow")
    if isinstance(slow, dict):
        slow_state = slow.get("state")
        if slow_state == "running":
            _poll_real_running(step, trunk, slow)
            return
        if slow_state == "searching":
            if isinstance(trunk, FixtureTrunk):
                _search_fixture_culprit(step, slow)
            else:
                _poll_real_searching(step, trunk, slow)
            return
        if slow_state == "reverting":
            _land_revert(step, trunk, slow, base_ref)
            return
        if slow_state == "unrepairable":
            if slow.get("at") == tip:
                return
            step.lane.pop("slow", None)

    if green is not None and green == tip:
        return

    batch_commits = trunk.commits_between(green, tip)
    if not batch_commits:
        return

    if isinstance(trunk, FixtureTrunk):
        outcome = _run_fixture_slow_at_tip(step, trunk, tip)
        if outcome is None:
            return
        if outcome.passed:
            _complete_passed_batch(step, trunk, tip=tip, batch_commits=batch_commits)
            return
        step.lane["slow"] = {
            "state": "searching",
            "at": tip,
            "greenBase": green,
            "batchCommits": batch_commits,
            "unit": outcome.unit,
            "detail": outcome.detail,
            "logPath": outcome.log_path,
            "failsFrom": outcome.fails_from,
        }
        step.actions.append(f"trunk-slow-failed {tip[:12]} ({outcome.unit or 'validate'})")
        return

    assert step.config.validate_command is not None
    log_rel = _next_slow_log_path(step)
    handle = _start_slow_job(
        step,
        trunk,
        commit=tip,
        argv=step.config.validate_command,
        log_rel=log_rel,
        label="validate",
    )
    step.lane["slow"] = {
        "state": "running",
        "at": tip,
        "greenBase": green,
        "batchCommits": batch_commits,
        "attempt": 1,
        "handle": handle,
        "logPath": log_rel,
    }
    step.actions.append(f"trunk-slow-started {tip[:12]}")
